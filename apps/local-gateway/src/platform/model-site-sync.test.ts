import { generateKeyPairSync } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import {
  gatewayRequestBodyDigest,
  verifyGatewayRequest,
} from "../../../web/src/lib/local-gateway/device-auth";
import { fetchGatewayModelSites } from "./model-site-sync";

const keys = generateKeyPairSync("ed25519");
const NOW = new Date("2026-11-03T12:00:00.000Z");

function database() {
  const values = new Map([["platform.lastSequence", "7"]]);
  return {
    transaction: <T>(operation: () => T) => operation(),
    setIdentity: () => undefined,
    getIdentity: () => null,
    setMeta: (key: string, value: string) => { values.set(key, value); },
    getMeta: (key: string) => values.get(key) ?? null,
    pragma: () => 0,
    execute: () => undefined,
    queryOne: () => null,
    queryAll: () => [],
    migrationVersions: () => [],
    close: () => undefined,
  };
}

const site = {
  siteId: "8".repeat(32),
  scopeRef: "9".repeat(32),
  name: "Primary OpenAI",
  provider: "openai",
  protocol: "openai_responses" as const,
  health: "healthy" as const,
  models: ["gpt-5.6-terra"],
  configVersion: 4,
};

describe("signed gateway model-site projection client", () => {
  it("returns only the validated redacted inventory", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true, result: [site] }));
    const result = await fetchGatewayModelSites({
      platformUrl: "https://platform.internal",
      companyId: "company-a",
      gatewayId: "a".repeat(32),
      database: database(),
      privateKey: keys.privateKey,
      fetch: fetchMock,
      now: () => NOW,
      nonce: () => "nonce-model-sites",
    });

    expect(result).toEqual({ ok: true, sites: [site] });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      "https://platform.internal/api/gateway/model-sites?companyId=company-a",
    );
  });

  it("rejects secret-bearing or malformed platform responses", async () => {
    const result = await fetchGatewayModelSites({
      platformUrl: "https://platform.internal",
      companyId: "company-a",
      gatewayId: "a".repeat(32),
      database: database(),
      privateKey: keys.privateKey,
      fetch: vi.fn(async () => Response.json({
        ok: true,
        result: [{ ...site, apiKey: "must-not-cross-boundary" }],
      })),
      now: () => NOW,
      nonce: () => "nonce-model-secret",
    });
    expect(result).toEqual({ ok: false, code: "platform_response_invalid", sites: [] });
  });

  it("rejects a signed model-site request whose query string was changed", async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true, result: [] }));
    await fetchGatewayModelSites({
      platformUrl: "https://platform.internal",
      companyId: "company-a",
      gatewayId: "a".repeat(32),
      database: database(),
      privateKey: keys.privateKey,
      fetch: fetchMock,
      now: () => NOW,
      nonce: () => "nonce-model-sites-query",
    });

    const request = fetchMock.mock.calls[0]?.[0];
    if (!request) throw new Error("Expected a model-site request");
    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    const tampered = await verifyGatewayRequest({
      publicKey: keys.publicKey.export({ format: "pem", type: "spki" }).toString(),
      method: "GET",
      path: "/api/gateway/model-sites?companyId=company-b",
      bodyDigest: gatewayRequestBodyDigest(""),
      timestamp: headers.get("x-gateway-timestamp") ?? "",
      nonce: headers.get("x-gateway-nonce") ?? "",
      sequence: Number(headers.get("x-gateway-sequence")),
      signature: headers.get("x-gateway-signature") ?? "",
      lastSequence: 6,
      now: NOW,
      nonceStore: { consume: async () => true },
    });
    expect(tampered).toEqual({ ok: false, code: "invalid_signature" });
    expect(new URL(String(request)).search).toBe("?companyId=company-a");
  });
});
