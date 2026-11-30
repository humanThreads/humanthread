export type ReadinessStatus = "ready" | "degraded" | "blocked";
export type ProbeCheckStatus = "passed" | "failed" | "unknown" | "not_run";

export interface ProbeResult {
  ok: boolean;
  code?: string;
}

export interface ReadinessInput {
  storage: () => Promise<ProbeResult>;
  worker: () => Promise<ProbeResult>;
  redis?: () => Promise<ProbeResult>;
  platform?: () => Promise<ProbeResult>;
}

export interface ReadinessReport {
  status: ReadinessStatus;
  checks: {
    storage: ProbeCheckStatus;
    worker: ProbeCheckStatus;
    redis?: ProbeCheckStatus;
    platform?: ProbeCheckStatus;
  };
  reason?: string;
}

export async function runReadinessProbe(input: ReadinessInput): Promise<ReadinessReport> {
  if (typeof input?.storage !== "function") throw new Error("Gateway storage probe is required");
  if (typeof input.worker !== "function") throw new Error("Gateway worker probe is required");

  const storage = await probe(input.storage, "storage");
  if (storage.check === "failed") {
    return withReason(
      { status: "blocked", checks: { storage: "failed", worker: "not_run" } },
      storage.reason,
    );
  }

  const worker = await probe(input.worker, "worker");
  if (worker.check === "failed") {
    return withReason(
      { status: "blocked", checks: { storage: "passed", worker: "failed" } },
      worker.reason,
    );
  }

  if (input.platform) {
    const platform = await probe(input.platform, "platform");
    if (platform.check === "failed") {
      return withReason({
        status: "blocked",
        checks: { storage: "passed", worker: "passed", platform: "failed" },
      }, platform.reason);
    }
    if (platform.check === "unknown") {
      return withReason({
        status: "degraded",
        checks: { storage: "passed", worker: "passed", platform: "unknown" },
      }, platform.reason);
    }
  }

  if (!input.redis) {
    return {
      status: "ready",
      checks: {
        storage: "passed",
        worker: "passed",
        ...(input.platform ? { platform: "passed" as const } : {}),
      },
    };
  }

  const redis = await probe(input.redis, "redis");
  if (redis.check === "failed") {
    return withReason({
      status: "blocked",
      checks: { storage: "passed", worker: "passed", redis: "failed" },
    }, redis.reason);
  }
  if (redis.check === "unknown") {
    return withReason({
      status: "degraded",
      checks: { storage: "passed", worker: "passed", redis: "unknown" },
    }, redis.reason);
  }
  return {
    status: "ready",
    checks: {
      storage: "passed",
      worker: "passed",
      redis: "passed",
      ...(input.platform ? { platform: "passed" as const } : {}),
    },
  };
}

function withReason(report: Omit<ReadinessReport, "reason">, reason: string | undefined): ReadinessReport {
  return reason ? { ...report, reason } : report;
}

async function probe(
  operation: () => Promise<ProbeResult>,
  name: "storage" | "worker" | "redis" | "platform",
): Promise<{ check: ProbeCheckStatus; reason?: string }> {
  try {
    const result = await operation();
    if (result.ok) return { check: "passed" };
    if (name === "redis" && result.code === "redis_unknown") {
      return { check: "unknown", reason: "redis:redis_unknown" };
    }
    return { check: "failed", reason: `${name}:${result.code ?? "probe_failed"}` };
  } catch {
    return { check: "failed", reason: `${name}:probe_error` };
  }
}
