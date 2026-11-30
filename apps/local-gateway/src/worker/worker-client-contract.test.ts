import { describe, expect, it } from "vitest";

import { parseWorkerMutation } from "./worker-http";

describe("Worker mutation contract", () => {
  it("accepts checkpoint references only inside the task workspace", () => {
    for (const checkpointRef of ["../escape", "/absolute", "checkpoints\\escape", "C:/checkpoint"]) {
      expect(() => parseWorkerMutation("checkpoint", {
        taskId: "task-1",
        slotId: "a".repeat(32),
        fencingEpoch: 1,
        checkpointRef,
        checkpoint: {},
      })).toThrow();
    }
  });
});
