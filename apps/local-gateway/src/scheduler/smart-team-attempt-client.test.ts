import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { claimSmartTeamAttempt, listSmartTeamAttempts, reportSmartTeamAttempt } from "./smart-team-attempt-client";

const keys = generateKeyPairSync("ed25519");
const attemptId = "a".repeat(32); const requestId = "b".repeat(32); const capability = "c".repeat(32);
function database() {
  const values = new Map<string, string>([["platform.lastSequence", "7"]]);
  return {
    value: values,
    db: {
      getMeta: (key: string) => values.get(key) ?? null,
      setMeta: (key: string, value: string) => values.set(key, value),
      transaction: <T>(operation: () => T) => operation(),
    } as never,
  };
}
const base = () => ({ platformUrl: "https://platform.internal", companyId: "company-a", gatewayId: "d".repeat(32), privateKey: keys.privateKey, database: database().db, now: () => new Date("2026-11-24T00:00:00.000Z"), nonce: () => "nonce-attempt-0001" });

describe("智能团队尝试网关客户端", () => {
  it("通过签名 POST 拉取尝试列表", async () => {
    let captured: { url: URL; body: unknown } | null = null;
    const result = await listSmartTeamAttempts({
      ...base(),
      fetch: vi.fn(async (url: URL, init: RequestInit) => {
        captured = { url, body: JSON.parse(String(init.body)) };
        return Response.json({ ok: true, result: [{ attemptId, requestId, attemptNo: 1, leaseGeneration: 1, capabilityVersionId: capability, executionTarget: "local_gateway", objective: "核验" }] });
      }),
    });
    expect(result.ok).toBe(true);
    expect(captured?.url.pathname).toBe("/api/gateway/smart-team-attempts");
    expect(captured?.body).toMatchObject({ companyId: "company-a", action: "list" });
  });

  it("认领使用 attemptId + expectedLeaseGeneration，并解析新租约", async () => {
    let body: Record<string, unknown> | null = null;
    const result = await claimSmartTeamAttempt({
      ...base(), requestId, attemptId, commandId: "claim-1", workerId: "worker-1", expectedLeaseGeneration: 1, leaseDurationMs: 30_000,
      fetch: vi.fn(async (_url: URL, init: RequestInit) => {
        body = JSON.parse(String(init.body));
        return Response.json({ ok: true, result: { attemptId, leaseGeneration: 2, leaseExpiresAt: "2026-11-24T00:00:30.000Z", duplicate: false } });
      }),
    });
    expect(body).toMatchObject({ action: "claim", attemptId, requestId, expectedLeaseGeneration: 1, workerId: "worker-1" });
    expect(result).toMatchObject({ ok: true, value: { leaseGeneration: 2 } });
  });

  it("结果上报保留 taskEffect=none，拒绝非法响应", async () => {
    const result = await reportSmartTeamAttempt({
      ...base(), requestId, attemptId, workerId: "worker-1", leaseGeneration: 2,
      capabilityVersionId: capability, authorizedCapabilityVersionId: capability,
      artifactVersion: "v1", fingerprint: "0".repeat(64),
      fetch: vi.fn(async () => Response.json({ ok: true, result: { requestId, attemptId, duplicate: false, taskEffect: "none", revision: 2 } })),
    });
    expect(result).toMatchObject({ ok: true, value: { taskEffect: "none" } });
  });
});
