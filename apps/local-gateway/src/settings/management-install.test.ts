import { describe, expect, it } from "vitest";

import { ONBOARDING_STEPS } from "../onboarding/steps";
import { loadInstallConsoleView } from "./management-install";

function view(overrides: Partial<Parameters<typeof loadInstallConsoleView>[0]> = {}) {
  return loadInstallConsoleView({
    dataDir: "/var/lib/humanthread-gateway",
    logsDir: "/logs",
    workerRuntime: null,
    environment: {},
    readiness: undefined,
    now: () => new Date("2026-11-04T12:00:00.000Z"),
    ...overrides,
  });
}

describe("gateway install console view", () => {
  it("renders all eight onboarding steps with honest runtime status", () => {
    const result = view({
      readiness: { status: "ready", checks: { storage: "passed", worker: "passed", platform: "passed" } },
    });

    expect(result.steps).toHaveLength(ONBOARDING_STEPS.length);
    expect(result.steps.map((step) => step.key)).toEqual(ONBOARDING_STEPS.map((step) => step.key));
    expect(result.steps.map((step) => step.title)).toEqual(ONBOARDING_STEPS.map((step) => step.title));
    expect(result.steps.find((step) => step.key === "bind")?.status).toBe("passed");
    expect(result.steps.find((step) => step.key === "probes")?.status).toBe("passed");
    expect(result.steps.find((step) => step.key === "ready")?.status).toBe("passed");
    expect(result.ready).toBe(true);
    expect(result.steps.find((step) => step.key === "state-storage")?.status).toBe("passed");
    // Counts not provided by the caller remain unknown, not completed.
    for (const key of ["environment", "worker-mounts", "capacity-slots", "model-credentials"] as const) {
      const step = result.steps.find((candidate) => candidate.key === key)!;
      expect(step.status).toBe("unknown");
      expect(step.detail).toContain("尚未读取");
    }
    expect(result.generatedAt).toBe("2026-11-04T12:00:00.000Z");
  });

  it("marks steps from real mount, env, slot and model counts", () => {
    const result = view({
      readiness: { status: "ready", checks: { storage: "passed", worker: "passed", platform: "passed" } },
      envConfigKeys: ["maven-settings.xml"],
      mountCount: 2,
      modelSiteCount: 1,
      residentSlots: 3,
    });
    for (const key of ["environment", "state-storage", "worker-mounts", "capacity-slots", "model-credentials"] as const) {
      expect(result.steps.find((step) => step.key === key)?.status).toBe("passed");
    }
  });

  it("marks blocked readiness steps with the real blocker", () => {
    const result = view({
      readiness: { status: "blocked", checks: { storage: "passed", worker: "failed", platform: "not_run" } },
    });

    expect(result.ready).toBe(false);
    expect(result.readinessStatus).toBe("blocked");
    expect(result.steps.find((step) => step.key === "ready")?.status).toBe("blocked");
    expect(result.steps.find((step) => step.key === "ready")?.detail).toContain("worker_failed");
    expect(result.steps.find((step) => step.key === "bind")?.status).toBe("pending");
  });

  it("never reports completion for an unknown readiness state", () => {
    const result = view({ readiness: undefined });
    expect(result.steps.find((step) => step.key === "ready")?.status).toBe("unknown");
    expect(result.ready).toBe(false);
  });

  it("detects the installation method from config and environment", () => {
    expect(view({ environment: { KUBERNETES_SERVICE_HOST: "192.0.2.10" } }).method).toBe("kubernetes");
    expect(view({ environment: { INVOCATION_ID: "abc" } }).method).toBe("linux-systemd");
    expect(view({ environment: { HUMANTHREAD_GATEWAY_OFFLINE_BUNDLE: "1" } }).method).toBe("offline");
    expect(view({ workerRuntime: { kind: "docker" } }).method).toBe("docker");
    expect(view({ environment: {} }).method).toBe("unknown");
    expect(view({ environment: { HUMANTHREAD_GATEWAY_INSTALL_METHOD: "kubernetes" } }).method).toBe("kubernetes");
    expect(view({ environment: {} }).methodLabel).toContain("无法判定");
  });

  it("explains stdin-only token delivery without exposing a token", () => {
    const result = view();
    expect(result.tokenDelivery.channel).toBe("stdin");
    expect(result.tokenDelivery.note).toContain("标准输入");
    expect(result.tokenDelivery.note).toContain("不显示");
    expect(JSON.stringify(result)).not.toMatch(/Bearer\s+[A-Za-z0-9._~-]{16,}/u);
    expect(JSON.stringify(result)).not.toMatch(/token["']?\s*[:=]\s*["'][A-Za-z0-9._~-]{16,}/iu);
  });
});
