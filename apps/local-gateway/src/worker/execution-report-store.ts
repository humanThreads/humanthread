import { z } from "zod";

import { deriveGatewayPersistenceId } from "../persistence/gateway-id";
import type { GatewayDatabase } from "../persistence/sqlite";

const lifecycleReportSchema = z.object({
  kind: z.literal("event"),
  agentRunId: z.string().trim().min(1).max(191),
  loopRunId: z.string().trim().min(1).max(191),
  loopNodeRunId: z.string().trim().min(1).max(191),
  loopNodeAttemptId: z.string().trim().min(1).max(191),
  attemptNo: z.number().int().positive(),
  leaseGeneration: z.number().int().positive(),
  sequence: z.number().int().nonnegative(),
  eventType: z.string().trim().regex(/^[a-z][a-z0-9_.-]{2,95}$/u),
  occurredAt: z.iso.datetime({ offset: true }),
  payloadSummary: z.unknown(),
}).strict();

const resultReportSchema = z.object({
  kind: z.literal("result"),
  agentRunId: z.string().trim().min(1).max(191),
  loopRunId: z.string().trim().min(1).max(191),
  loopNodeRunId: z.string().trim().min(1).max(191),
  loopNodeAttemptId: z.string().trim().min(1).max(191),
  attemptNo: z.number().int().positive(),
  leaseGeneration: z.number().int().positive(),
  result: z.object({
    outcome: z.enum(["success", "failure"]),
    output: z.unknown(),
    artifactRefs: z.array(z.string().trim().min(1).max(1_024)).max(512),
    effectReceipts: z.array(z.unknown()).max(256),
    failure: z.unknown().optional(),
  }).strict(),
}).strict();

export const executionReportSchema = z.discriminatedUnion("kind", [
  lifecycleReportSchema,
  resultReportSchema,
]);

export type ExecutionReport = z.infer<typeof executionReportSchema>;

export interface StoredExecutionReport {
  id: string;
  taskId: string;
  slotId: string;
  report: ExecutionReport;
  createdAt: string;
}

export interface ExecutionReportStore {
  put(input: {
    taskId: string;
    slotId: string;
    report: unknown;
  }): Promise<{ report: ExecutionReport; duplicate: boolean }>;
  list(input: {
    taskId: string;
    slotId: string;
    limit?: number;
  }): Promise<StoredExecutionReport[]>;
  pending(input: { now: Date; limit?: number }): Promise<StoredExecutionReport[]>;
  markDelivered(input: { reportId: string; now: Date }): Promise<void>;
  markFailed(input: { reportId: string; now: Date; code: string }): Promise<void>;
}

export function createExecutionReportStore(
  database: GatewayDatabase,
  options: { now?: () => Date } = {},
): ExecutionReportStore {
  const now = options.now ?? (() => new Date());
  return {
    async put(input) {
      const report = executionReportSchema.parse(input.report);
      const taskId = deriveGatewayPersistenceId("task", input.taskId);
      const reportDigest = deriveGatewayPersistenceId("execution-report", reportKey(report));
      const existing = database.queryOne(`
        SELECT report_json FROM gateway_worker_execution_reports
        WHERE report_id = ? AND task_id = ? AND slot_id = ?
      `, reportDigest, taskId, input.slotId);
      if (existing) {
        const stored = executionReportSchema.parse(JSON.parse(String(existing.report_json)));
        if (!sameReport(stored, report)) {
          throw executionReportError("gateway_execution_report_conflict", "Execution report identity conflicts");
        }
        return { report: stored, duplicate: true };
      }
      const createdAt = now().toISOString();
      database.execute(`
        INSERT INTO gateway_worker_execution_reports (
          report_id, task_id, slot_id, report_kind, sequence, report_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
      reportDigest,
      taskId,
      input.slotId,
      report.kind,
      report.kind === "event" ? report.sequence : null,
      JSON.stringify(report),
      createdAt,
      );
      database.execute(`
        INSERT INTO gateway_worker_execution_report_outbox (
          report_id, task_id, task_ref, slot_id, delivery_state, attempts,
          next_attempt_at, last_error, delivered_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, ?, ?)
      `, reportDigest, taskId, input.taskId, input.slotId, createdAt, createdAt, createdAt);
      return { report, duplicate: false };
    },
    async list(input) {
      const rows = database.queryAll(`
        SELECT report_id, report_json, created_at
        FROM gateway_worker_execution_reports
        WHERE task_id = ? AND slot_id = ?
        ORDER BY created_at ASC, report_id ASC
        LIMIT ?
      `, deriveGatewayPersistenceId("task", input.taskId), input.slotId, input.limit ?? 500);
      return rows.flatMap((row) => {
        const parsed = executionReportSchema.safeParse(JSON.parse(String(row.report_json)));
        return parsed.success ? [{
          id: String(row.report_id),
          taskId: input.taskId,
          slotId: input.slotId,
          report: parsed.data,
          createdAt: String(row.created_at),
        }] : [];
      });
    },
    async pending({ now, limit = 100 }) {
      const rows = database.queryAll(`
        SELECT report.report_id, report.task_id, outbox.task_ref, report.slot_id,
          report.report_json, report.created_at
        FROM gateway_worker_execution_report_outbox AS outbox
        JOIN gateway_worker_execution_reports AS report ON report.report_id = outbox.report_id
        WHERE outbox.delivery_state = 'pending' AND outbox.next_attempt_at <= ?
        ORDER BY outbox.created_at ASC, outbox.report_id ASC
        LIMIT ?
      `, now.toISOString(), limit);
      return rows.flatMap((row) => {
        const parsed = executionReportSchema.safeParse(JSON.parse(String(row.report_json)));
        if (!parsed.success) return [];
        return [{
          id: String(row.report_id),
          taskId: String(row.task_ref),
          slotId: String(row.slot_id),
          report: parsed.data,
          createdAt: String(row.created_at),
        }];
      });
    },
    async markDelivered({ reportId, now }) {
      database.execute(`
        UPDATE gateway_worker_execution_report_outbox
        SET delivery_state = 'delivered', delivered_at = ?, last_error = NULL, updated_at = ?
        WHERE report_id = ?
      `, now.toISOString(), now.toISOString(), reportId);
    },
    async markFailed({ reportId, now, code }) {
      const row = database.queryOne(`
        SELECT attempts FROM gateway_worker_execution_report_outbox WHERE report_id = ?
      `, reportId);
      const attempts = Number(row?.attempts ?? 0) + 1;
      const delayMs = Math.min(2 ** attempts * 1_000, 300_000);
      database.execute(`
        UPDATE gateway_worker_execution_report_outbox
        SET attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ?
        WHERE report_id = ?
      `, attempts, new Date(now.getTime() + delayMs).toISOString(), code.slice(0, 191), now.toISOString(), reportId);
    },
  };
}

function reportKey(report: ExecutionReport): string {
  return report.kind === "event"
    ? `event:${report.agentRunId}:${report.sequence}`
    : `result:${report.agentRunId}`;
}

function sameReport(left: ExecutionReport, right: ExecutionReport): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function executionReportError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}
