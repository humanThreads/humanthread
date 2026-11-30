import { z } from "zod";

import { deriveGatewayPersistenceId } from "../persistence/gateway-id";
import type { GatewayDatabase } from "../persistence/sqlite";

const executionAssignmentSchema = z.object({
  workerKind: z.literal("linux"),
  agentRunId: z.string().trim().min(1).max(191),
  slotId: z.string().regex(/^[a-f0-9]{32}$/u).optional(),
  taskId: z.string().trim().min(1).max(191).optional(),
  projectId: z.string().trim().min(1).max(191),
  loopRunId: z.string().trim().min(1).max(191),
  loopNodeRunId: z.string().trim().min(1).max(191),
  loopNodeAttemptId: z.string().trim().min(1).max(191),
  attemptNo: z.number().int().positive(),
  leaseGeneration: z.number().int().positive(),
  acceptedThroughSequence: z.number().int().nonnegative(),
  prompt: z.string(),
  executionSnapshot: z.record(z.string(), z.unknown()),
  credentialRequirements: z.array(z.object({
    name: z.string().trim().min(1).max(191),
    purpose: z.enum(["database", "git", "license", "mcp", "other"]),
    version: z.number().int().positive(),
  }).strict()).max(128),
  executionCredentials: z.object({
    apiKey: z.literal(""),
    environment: z.record(z.string(), z.string()).optional(),
  }).strict(),
}).passthrough().superRefine((value, context) => {
  if (value.executionCredentials.environment && Object.keys(value.executionCredentials.environment).length > 0) {
    context.addIssue({
      code: "custom",
      path: ["executionCredentials", "environment"],
      message: "Gateway execution assignments must not contain credential values",
    });
  }
});

export type StoredGatewayExecutionAssignment = z.infer<typeof executionAssignmentSchema>;

export interface GatewayExecutionAssignmentStore {
  put(input: {
    taskId: string;
    slotId: string;
    assignment: unknown;
  }): Promise<StoredGatewayExecutionAssignment>;
  find(input: {
    taskId: string;
    slotId: string;
  }): Promise<StoredGatewayExecutionAssignment | null>;
  delete(input: { taskId: string; slotId: string }): Promise<void>;
}

export interface GatewayExecutionModelKeyInput {
  assignment: StoredGatewayExecutionAssignment;
}

export function createGatewayExecutionAssignmentStore(database: GatewayDatabase): GatewayExecutionAssignmentStore {
  return {
    async put(input) {
      const parsed = executionAssignmentSchema.safeParse(input.assignment);
      if (!parsed.success
        || (parsed.data.taskId !== undefined && parsed.data.taskId !== input.taskId)
        || (parsed.data.slotId !== undefined && parsed.data.slotId !== input.slotId)) {
        throw executionStoreError("gateway_execution_assignment_invalid", "Gateway execution assignment is invalid");
      }
      const taskDigest = deriveGatewayPersistenceId("task", input.taskId);
      database.execute(`
        INSERT INTO gateway_worker_execution_assignments (
          task_id, slot_id, assignment_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(task_id) DO UPDATE SET
          slot_id = excluded.slot_id,
          assignment_json = excluded.assignment_json,
          updated_at = excluded.updated_at
      `, taskDigest, input.slotId, JSON.stringify(parsed.data), new Date().toISOString(), new Date().toISOString());
      return parsed.data;
    },
    async find(input) {
      const row = database.queryOne(`
        SELECT assignment_json FROM gateway_worker_execution_assignments
        WHERE task_id = ? AND slot_id = ?
      `, deriveGatewayPersistenceId("task", input.taskId), input.slotId);
      if (!row) return null;
      const parsed = executionAssignmentSchema.safeParse(JSON.parse(String(row.assignment_json)));
      return parsed.success ? parsed.data : null;
    },
    async delete(input) {
      database.execute(
        "DELETE FROM gateway_worker_execution_assignments WHERE task_id = ? AND slot_id = ?",
        deriveGatewayPersistenceId("task", input.taskId),
        input.slotId,
      );
    },
  };
}

function executionStoreError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}
