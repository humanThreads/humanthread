import { createHash, type KeyObject } from "node:crypto";

import type { GatewayDatabase } from "../persistence/sqlite";
import {
  executionReportSchema,
  type ExecutionReportStore,
  type StoredExecutionReport,
} from "../worker/execution-report-store";
import { sendGatewaySignedRequest } from "./signed-request";

export interface ExecutionPlatformReporter {
  report(input: {
    taskId: string;
    slotId: string;
    stored: StoredExecutionReport;
  }): Promise<void>;
}

export function createExecutionPlatformReporter(input: {
  database: GatewayDatabase;
  reports: ExecutionReportStore;
  apiBaseUrl: string | null;
  privateKey: KeyObject | null;
  fetch?: typeof fetch;
  now?: () => Date;
  nonce?: () => string;
}): ExecutionPlatformReporter {
  return {
    async report({ stored, taskId, slotId }) {
      if (!input.apiBaseUrl || !input.privateKey) return;
      const nodeId = input.database.getMeta("platform.nodeId");
      const companyId = input.database.getMeta("platform.companyId");
      if (!nodeId || !companyId) throw new Error("gateway_execution_report_registration_missing");
      const now = (input.now ?? (() => new Date()))();
      const response = await sendGatewaySignedRequest({
        database: input.database,
        url: `${input.apiBaseUrl.replace(/\/$/u, "")}/api/gateway/events`,
        method: "POST",
        body: (_timestamp: string, sequence: number) => {
          const event = toGatewayEvent({
            taskId,
            slotId,
            report: stored,
            nodeId,
            companyId,
            sequence,
            idempotencyKey: stored.id,
          });
          return JSON.stringify({ companyId, events: [event] });
        },
        gatewayId: nodeId,
        privateKey: input.privateKey,
        ...(input.fetch ? { fetch: input.fetch } : {}),
        now: () => now,
        ...(input.nonce ? { nonce: input.nonce } : {}),
      });

      const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!response.ok || payload?.ok !== true) {
        throw Object.assign(new Error("gateway_execution_report_delivery_failed"), {
          code: "gateway_execution_report_delivery_failed",
          status: response.status,
        });
      }
    },
  };
}

function toGatewayEvent(input: {
  taskId: string;
  slotId: string;
  report: StoredExecutionReport;
  nodeId: string;
  companyId: string;
  sequence: number;
  idempotencyKey: string;
}) {
  const report = executionReportSchema.parse(input.report.report);
  const eventType = report.kind === "event"
    ? report.eventType
    : report.result.outcome === "success" ? "task.completed" : "task.interrupted";
  const observedAt = report.kind === "event" ? report.occurredAt : new Date().toISOString();
  return {
    id: createHash("md5")
      .update(`humanthread-gateway-execution-event-v1\0${input.idempotencyKey}`, "utf8")
      .digest("hex"),
    companyId: input.companyId,
    gatewayId: input.nodeId,
    sequence: input.sequence,
    idempotencyKey: input.idempotencyKey,
    type: eventType,
    taskId: input.taskId,
    occurredAt: observedAt,
    payload: {
      ...(report.kind === "event"
        ? { payloadSummary: report.payloadSummary }
        : {
            result: report.result,
            executionState: report.result.outcome === "success" ? "succeeded" : "failed",
          }),
      agentRunId: report.agentRunId,
      loopRunId: report.loopRunId,
      loopNodeRunId: report.loopNodeRunId,
      loopNodeAttemptId: report.loopNodeAttemptId,
      attemptNo: report.attemptNo,
      leaseGeneration: report.leaseGeneration,
      slotId: input.slotId,
      occurredAt: observedAt,
    },
  };
}
