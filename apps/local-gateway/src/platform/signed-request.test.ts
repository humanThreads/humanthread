import { generateKeyPairSync } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import type { GatewayDatabase } from "../persistence/sqlite";
import { sendGatewaySignedRequest } from "./signed-request";

const keys = generateKeyPairSync("ed25519");

function database(lastSequence = 7) {
  const values = new Map([["platform.lastSequence", String(lastSequence)]]);
  return {
    values,
    database: {
      transaction: <T>(operation: () => T) => operation(),
      getMeta: (key: string) => values.get(key) ?? null,
      setMeta: (key: string, value: string) => { values.set(key, value); },
    } as GatewayDatabase,
  };
}

describe("gateway signed platform request sender", () => {
  it("serializes reservation and delivery so requests arrive in sequence order", async () => {
    const state = database();
    const arrivals: number[] = [];
    let releaseSlowFirst: (() => void) | undefined;
    const slowFirstReleased = new Promise<void>((resolve) => {
      releaseSlowFirst = resolve;
    });
    const fetch = vi.fn(async (_url: URL | RequestInfo, init?: RequestInit) => {
      const sequence = Number(new Headers(init?.headers).get("x-gateway-sequence"));
      if (sequence === 8) await slowFirstReleased;
      arrivals.push(sequence);
      return Response.json({ ok: true, result: {} });
    });

    const first = sendGatewaySignedRequest({
      database: state.database,
      url: "https://platform.internal/api/gateway/heartbeat",
      method: "POST",
      body: JSON.stringify({ kind: "heartbeat" }),
      gatewayId: "c".repeat(32),
      privateKey: keys.privateKey,
      fetch,
      now: () => new Date("2026-11-02T14:00:00.000Z"),
      nonce: () => `nonce-${arrivals.length}`,
    });
    const second = sendGatewaySignedRequest({
      database: state.database,
      url: "https://platform.internal/api/gateway/project-bindings?companyId=company-a",
      method: "GET",
      body: "",
      gatewayId: "c".repeat(32),
      privateKey: keys.privateKey,
      fetch,
      now: () => new Date("2026-11-02T14:00:00.000Z"),
      nonce: () => `nonce-${arrivals.length}`,
    });

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(arrivals).toEqual([]);
    releaseSlowFirst?.();
    await Promise.all([first, second]);

    expect(arrivals).toEqual([8, 9]);
    expect(state.values.get("platform.lastSequence")).toBe("9");
  });

  it("passes one signed timestamp to the body builder and signature", async () => {
    const state = database();
    let captured: RequestInit | undefined;
    let observedAt = "";
    await sendGatewaySignedRequest({
      database: state.database,
      url: "https://platform.internal/api/gateway/heartbeat",
      method: "POST",
      body: () => JSON.stringify({ observedAt }),
      gatewayId: "c".repeat(32),
      privateKey: keys.privateKey,
      fetch: async (_url, init) => {
        captured = init;
        return Response.json({ ok: true });
      },
      now: () => new Date("2026-11-02T14:00:00.000Z"),
      nonce: () => "nonce-one-timestamp",
    });
    const headers = new Headers(captured?.headers);
    expect(headers.get("x-gateway-timestamp")).toBe("2026-11-02T14:00:00.000Z");
  });

  it("allows later signed requests to continue after a failed delivery", async () => {
    const state = database();
    const fetch = vi.fn()
      .mockRejectedValueOnce(new Error("network unavailable"))
      .mockResolvedValueOnce(Response.json({ ok: true, result: {} }));

    await expect(sendGatewaySignedRequest({
      database: state.database,
      url: "https://platform.internal/api/gateway/heartbeat",
      method: "POST",
      body: "{}",
      gatewayId: "c".repeat(32),
      privateKey: keys.privateKey,
      fetch,
    })).rejects.toThrow("network unavailable");

    await expect(sendGatewaySignedRequest({
      database: state.database,
      url: "https://platform.internal/api/gateway/project-bindings?companyId=company-a",
      method: "GET",
      body: "",
      gatewayId: "c".repeat(32),
      privateKey: keys.privateKey,
      fetch,
    })).resolves.toMatchObject({ ok: true });

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(state.values.get("platform.lastSequence")).toBe("9");
  });
});
