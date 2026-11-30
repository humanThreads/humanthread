import { describe, expect, it } from "vitest";

import { runReadinessProbe } from "./readiness";

const passing = {
  storage: async () => ({ ok: true as const }),
  worker: async () => ({ ok: true as const }),
};

describe("gateway readiness", () => {
  it("does not report ready when storage or worker probes fail", async () => {
    await expect(runReadinessProbe({
      ...passing,
      storage: async () => ({ ok: false, code: "storage_unavailable" }),
    })).resolves.toMatchObject({
      status: "blocked",
      checks: { storage: "failed" },
    });

    await expect(runReadinessProbe({
      ...passing,
      worker: async () => ({ ok: false, code: "worker_unavailable" }),
    })).resolves.toMatchObject({
      status: "blocked",
      checks: { worker: "failed" },
    });
  });

  it("reports ready only after every required real probe passes", async () => {
    await expect(runReadinessProbe(passing)).resolves.toEqual({
      status: "ready",
      checks: { storage: "passed", worker: "passed" },
    });
  });

  it("degrades when an optional dependency is unknown but never ready", async () => {
    await expect(runReadinessProbe({
      ...passing,
      redis: async () => ({ ok: false, code: "redis_unknown" }),
    })).resolves.toMatchObject({
      status: "degraded",
      checks: { storage: "passed", worker: "passed", redis: "unknown" },
    });
  });

  it("maps thrown probes to failed without leaking exception text", async () => {
    await expect(runReadinessProbe({
      ...passing,
      storage: async () => {
        throw new Error("sensitive driver detail");
      },
    })).resolves.toEqual({
      status: "blocked",
      checks: { storage: "failed", worker: "not_run" },
      reason: "storage:probe_error",
    });
  });

  it("does not run a worker probe after a blocking storage failure", async () => {
    let workerCalled = false;
    const result = await runReadinessProbe({
      ...passing,
      storage: async () => ({ ok: false, code: "storage_unavailable" }),
      worker: async () => {
        workerCalled = true;
        return { ok: true };
      },
    });
    expect(result).toMatchObject({ status: "blocked", reason: "storage:storage_unavailable" });
    expect(workerCalled).toBe(false);
  });

  it("requires explicit storage and worker probes", async () => {
    await expect(runReadinessProbe({} as never)).rejects.toThrow(/storage/u);
  });

  it("blocks readiness when the last platform heartbeat is stale", async () => {
    await expect(runReadinessProbe({
      ...passing,
      platform: async () => ({ ok: false, code: "heartbeat_stale" }),
    })).resolves.toEqual({
      status: "blocked",
      checks: { storage: "passed", worker: "passed", platform: "failed" },
      reason: "platform:heartbeat_stale",
    });
  });
});
