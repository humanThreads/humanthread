import { describe, expect, it } from "vitest";

import { gatewayAssignmentSchema } from "./gateway-assignment";
import { workerExecutionSnapshotSchema } from "./worker-execution-snapshot";

const assignment = {
  version: 1 as const,
  taskId: "task_1",
  slotId: "a".repeat(32),
  taskShortId: "HT100001",
  taskPath: "/data/humanthread/HT100001",
  modelEntry: "https://gateway.internal/v1",
  capabilities: ["workspace.write", "command.execute"],
  checkpointRef: "checkpoint-8",
};

describe("gateway assignment v1", () => {
  it("requires a dedicated gateway assignment version and rejects platform secrets", () => {
    expect(gatewayAssignmentSchema.safeParse(assignment).success).toBe(true);
    for (const field of ["apiKey", "environment", "bootstrapToken", "privateKey"]) {
      expect(gatewayAssignmentSchema.safeParse({
        ...assignment,
        [field]: "fixture-secret",
      }).success).toBe(false);
    }
    expect(workerExecutionSnapshotSchema.safeParse(assignment).success).toBe(false);
  });

  it("binds a task to one fixed workspace path, slot and capability set", () => {
    expect(gatewayAssignmentSchema.safeParse({
      ...assignment,
      taskPath: "/data/humanthread/HT100002",
    }).success).toBe(false);
    expect(gatewayAssignmentSchema.safeParse({
      ...assignment,
      taskPath: "/data/humanthread/../HT100001",
    }).success).toBe(false);
    expect(gatewayAssignmentSchema.safeParse({
      ...assignment,
      taskPath: "/data/humanthread/HT10000",
    }).success).toBe(false);
    expect(gatewayAssignmentSchema.safeParse({
      ...assignment,
      slotId: "not-an-md5",
    }).success).toBe(false);
    expect(gatewayAssignmentSchema.safeParse({
      ...assignment,
      modelEntry: "https://user:password@gateway.internal/v1",
    }).success).toBe(false);
    expect(gatewayAssignmentSchema.safeParse({
      ...assignment,
      version: 2,
    }).success).toBe(false);
  });

  it("normalizes capabilities so duplicate grants cannot alter assignment identity", () => {
    const parsed = gatewayAssignmentSchema.parse({
      ...assignment,
      capabilities: ["workspace.write", "command.execute", "workspace.write"],
    });

    expect(parsed.capabilities).toEqual(["command.execute", "workspace.write"]);
  });

  it("rejects checkpoint references that could escape the task workspace", () => {
    for (const checkpointRef of ["../checkpoint", "/checkpoint", "checkpoint\\escape", "C:/checkpoint"]) {
      expect(gatewayAssignmentSchema.safeParse({
        ...assignment,
        checkpointRef,
      }).success).toBe(false);
    }
    expect(gatewayAssignmentSchema.safeParse({
      ...assignment,
      checkpointRef: null,
    }).success).toBe(true);
  });
});
