export interface ProbeResult {
  readonly ok: boolean;
  readonly code?: string;
}

export interface ReadinessProbes {
  readonly platform: ProbeResult;
  readonly worker: ProbeResult;
  readonly model: ProbeResult;
  readonly storage: ProbeResult;
}

export interface ReadinessVerdict {
  readonly ready: boolean;
  readonly blockers: readonly string[];
}

/**
 * 就绪门禁：平台、Worker、模型、存储四项探针全部通过才允许接任务。
 * 「容器 Running / 页面可打开」不构成就绪证据。
 */
export function evaluateReadiness(probes: ReadinessProbes): ReadinessVerdict {
  const blockers: string[] = [];
  for (const key of ["platform", "worker", "model", "storage"] as const) {
    const probe = probes[key] as ProbeResult | undefined;
    if (!probe) {
      blockers.push(`${key}_probe_missing`);
      continue;
    }
    if (!probe.ok) blockers.push(probe.code ?? `${key}_probe_failed`);
  }
  return { ready: blockers.length === 0, blockers };
}

export function assertGatewayReady(verdict: ReadinessVerdict): void {
  if (verdict.ready) return;
  throw Object.assign(new Error("Gateway is not ready"), {
    code: "gateway_not_ready",
    blockers: [...verdict.blockers],
  });
}
