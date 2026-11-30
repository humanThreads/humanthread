import { describe, expect, it } from "vitest";

import { applyMaintenance } from "./maintenance";

describe("gateway storage maintenance", () => {
  it("blocks readiness while storage maintenance is requested", () => {
    expect(applyMaintenance({
      status: "ready",
      checks: { storage: "passed", worker: "passed" },
    }, { mode: "blocked" })).toEqual({
      status: "blocked",
      checks: { storage: "failed", worker: "not_run" },
      reason: "storage:storage_maintenance",
    });
  });

  it("leaves readiness unchanged outside maintenance", () => {
    expect(applyMaintenance({
      status: "ready",
      checks: { storage: "passed", worker: "passed" },
    }, { mode: "normal" })).toEqual({
      status: "ready",
      checks: { storage: "passed", worker: "passed" },
    });
  });
});
