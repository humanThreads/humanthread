import { describe, expect, it } from "vitest";

import {
  PLATFORM_TASK_STATES,
  WORKER_EXECUTION_STATES,
  transitionExecution,
  transitionPlatform,
} from "./state-machine";

describe("task dual-layer state machine", () => {
  it("keeps the exact platform and gateway execution state vocabulary", () => {
    expect(PLATFORM_TASK_STATES).toEqual([
      "starting",
      "queued",
      "resource_requested",
      "dispatching",
      "dispatched",
      "running",
      "blocked",
      "approval_pending",
      "syncing",
      "succeeded",
      "failed",
      "cancelled",
    ]);
    expect(WORKER_EXECUTION_STATES).toEqual([
      "queued",
      "slot_reserved",
      "dispatching",
      "preparing",
      "running",
      "blocked",
      "awaiting_approval",
      "resuming",
      "cleanup_pending",
      "succeeded",
      "failed",
      "cancelled",
      "released",
    ]);
  });

  it("rejects a platform projection that skips the dispatch lifecycle", () => {
    expect(() => transitionPlatform("starting", "running")).toThrow(/transition/u);
  });

  it("allows a recoverable execution block to resume on the same task identity", () => {
    expect(transitionExecution("running", "blocked")).toBe("blocked");
    expect(transitionExecution("blocked", "resuming")).toBe("resuming");
    expect(transitionExecution("resuming", "running")).toBe("running");
  });
});
