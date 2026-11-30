import { describe, expect, it } from "vitest";

import { assertGatewayReady, evaluateReadiness, type ReadinessProbes } from "./probe";

const ready: ReadinessProbes = {
  platform: { ok: true },
  worker: { ok: true },
  model: { ok: true },
  storage: { ok: true },
};

describe("gateway readiness gate", () => {
  it("is ready only when platform, worker, model and storage probes all pass", () => {
    expect(evaluateReadiness(ready)).toMatchObject({ ready: true, blockers: [] });
  });

  it("lists every failing probe as a blocker", () => {
    const result = evaluateReadiness({
      platform: { ok: false, code: "platform_unreachable" },
      worker: { ok: false, code: "worker_unavailable" },
      model: { ok: false, code: "model_probe_failed" },
      storage: { ok: false, code: "storage_probe_failed" },
    });
    expect(result.ready).toBe(false);
    expect(result.blockers).toEqual([
      "platform_unreachable",
      "worker_unavailable",
      "model_probe_failed",
      "storage_probe_failed",
    ]);
  });

  it("does not treat a running container or an open page as ready", () => {
    const result = evaluateReadiness({
      platform: { ok: true },
      worker: { ok: false, code: "worker_unavailable" },
      model: { ok: true },
      storage: { ok: true },
    });
    expect(result.ready).toBe(false);
    expect(result.blockers).toEqual(["worker_unavailable"]);
  });

  it("rejects readiness with a missing probe", () => {
    expect(evaluateReadiness({ ...ready, storage: undefined } as never))
      .toMatchObject({ ready: false, blockers: ["storage_probe_missing"] });
  });

  it("fails closed when the gateway is not ready", () => {
    expect(() => assertGatewayReady({ ready: false, blockers: ["worker_unavailable"] }))
      .toThrowError(expect.objectContaining({ code: "gateway_not_ready" }));
    expect(assertGatewayReady({ ready: true, blockers: [] })).toBeUndefined();
  });
});
