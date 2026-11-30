import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { deriveGatewayPersistenceId } from "../persistence/gateway-id";
import { openGatewayDatabase, type GatewayDatabase } from "../persistence/sqlite";
import { createGatewayExecutionAssignmentStore } from "./execution-store";

const paths: string[] = [];
const databases: GatewayDatabase[] = [];

afterEach(async () => {
  for (const database of databases.splice(0)) database.close();
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "humanthread-gateway-execution-"));
  paths.push(root);
  const database = await openGatewayDatabase({
    path: join(root, "gateway.db"),
    mode: "single",
    dataDir: root,
  });
  databases.push(database);
  return { database, store: createGatewayExecutionAssignmentStore(database) };
}

const assignment = {
  workerKind: "linux" as const,
  agentRunId: "agent-run-1",
  taskId: "task-1",
  slotId: "a".repeat(32),
  projectId: "project-1",
  loopRunId: "loop-run-1",
  loopNodeRunId: "node-run-1",
  loopNodeAttemptId: "attempt-1",
  attemptNo: 1,
  leaseGeneration: 2,
  acceptedThroughSequence: 0,
  prompt: "Run the task",
  executionSnapshot: {
    version: 1,
    workerPoolId: "b".repeat(32),
    resourcePolicyVersion: `sha256:${"c".repeat(64)}`,
    resources: { gpu: false, unityBuild: false },
    deliveryPolicy: { requireGitDelivery: false },
    grants: [],
    logPolicy: { redactCredentials: true },
  },
  credentialRequirements: [],
  executionCredentials: { apiKey: "" },
};

describe("gateway execution assignment store", () => {
  it("persists a complete secret-free execution assignment for the task slot", async () => {
    const { database, store } = await fixture();
    database.execute(`
      INSERT INTO gateway_worker_slots (
        slot_id, ha_group_id, capacity_kind, lifecycle, health,
        block_reason, capabilities_json, current_task_id, runtime_id, updated_at
      ) VALUES (?, ?, 'resident', 'provisioning', 'online', NULL, '[]', NULL, NULL, ?)
    `, assignment.slotId, "d".repeat(32), "2026-10-31T00:00:00.000Z");

    await expect(store.put({
      taskId: assignment.taskId,
      slotId: assignment.slotId,
      assignment,
    })).resolves.toEqual(assignment);
    expect(database.queryOne(`
      SELECT task_id, slot_id FROM gateway_worker_execution_assignments
    `)).toEqual({
      task_id: deriveGatewayPersistenceId("task", assignment.taskId),
      slot_id: assignment.slotId,
    });
    await expect(store.find({ taskId: assignment.taskId, slotId: assignment.slotId })).resolves.toEqual(assignment);
    await store.delete({ taskId: assignment.taskId, slotId: assignment.slotId });
    await expect(store.find({ taskId: assignment.taskId, slotId: assignment.slotId })).resolves.toBeNull();
  });

  it("rejects a raw task identifier in the execution assignment relation", async () => {
    const { database } = await fixture();
    database.execute(`
      INSERT INTO gateway_worker_slots (
        slot_id, ha_group_id, capacity_kind, lifecycle, health,
        block_reason, capabilities_json, current_task_id, runtime_id, updated_at
      ) VALUES (?, ?, 'resident', 'provisioning', 'online', NULL, '[]', NULL, NULL, ?)
    `, assignment.slotId, "d".repeat(32), "2026-10-31T00:00:00.000Z");

    expect(() => database.execute(`
      INSERT INTO gateway_worker_execution_assignments (
        task_id, slot_id, assignment_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?)
    `,
    assignment.taskId,
    assignment.slotId,
    JSON.stringify(assignment),
    "2026-10-31T00:00:00.000Z",
    "2026-10-31T00:00:00.000Z",
    )).toThrow();
  });

  it("rejects credential values and mismatched task or slot identity", async () => {
    const { store } = await fixture();

    await expect(store.put({
      taskId: assignment.taskId,
      slotId: assignment.slotId,
      assignment: {
        ...assignment,
        executionCredentials: { apiKey: "plaintext-model-key" },
      },
    })).rejects.toMatchObject({ code: "gateway_execution_assignment_invalid" });
    await expect(store.put({
      taskId: "task-other",
      slotId: assignment.slotId,
      assignment,
    })).rejects.toMatchObject({ code: "gateway_execution_assignment_invalid" });
    const { credentialRequirements: _credentialRequirements, ...withoutCredentialRequirements } = assignment;
    await expect(store.put({
      taskId: assignment.taskId,
      slotId: assignment.slotId,
      assignment: withoutCredentialRequirements,
    })).rejects.toMatchObject({ code: "gateway_execution_assignment_invalid" });
  });
});
