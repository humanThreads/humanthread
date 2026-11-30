import { generateKeyPairSync, sign } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  gatewayRequestBodyDigest,
  gatewayRequestSigningMessage,
  verifyGatewayRequest,
} from "./device-auth";

const now = new Date("2026-10-28T10:00:30.000Z");
const keys = generateKeyPairSync("ed25519");
const publicKey = keys.publicKey.export({ format: "pem", type: "spki" }).toString();

function fixture(overrides: Record<string, unknown> = {}) {
  const request = {
    method: "POST",
    path: "/api/gateway/events",
    bodyDigest: gatewayRequestBodyDigest('{"events":[]}'),
    timestamp: "2026-10-28T10:00:00.000Z",
    nonce: "nonce-0000000001",
    sequence: 5,
  };
  const signature = sign(
    null,
    Buffer.from(gatewayRequestSigningMessage(request), "utf8"),
    keys.privateKey,
  ).toString("base64url");

  return {
    publicKey,
    ...request,
    signature,
    lastSequence: 4,
    nonceStore: {
      consume: async (nonce: string, expiresAt: Date) => {
        void nonce;
        void expiresAt;
        return true;
      },
    },
    now,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("gateway device request authentication", () => {
  it("accepts an Ed25519-signed request and advances the sequence", async () => {
    await expect(verifyGatewayRequest(fixture())).resolves.toEqual({
      ok: true,
      nextSequence: 5,
    });
  });

  it("rejects a replayed nonce", async () => {
    await expect(verifyGatewayRequest(fixture({
      nonceStore: {
        consume: async () => false,
      },
    }))).resolves.toMatchObject({ ok: false, code: "replayed_nonce" });
  });

  it("rejects a stale timestamp", async () => {
    await expect(verifyGatewayRequest(fixture({
      timestamp: "2020-01-01T00:00:00.000Z",
    }))).resolves.toMatchObject({ ok: false, code: "stale_timestamp" });
  });

  it("rejects a timestamp too far in the future", async () => {
    await expect(verifyGatewayRequest(fixture({
      timestamp: "2026-10-28T10:10:00.000Z",
    }))).resolves.toMatchObject({ ok: false, code: "stale_timestamp" });
  });

  it("rejects a tampered body digest", async () => {
    await expect(verifyGatewayRequest(fixture({
      bodyDigest: gatewayRequestBodyDigest('{"events":[{"tampered":true}]}'),
    }))).resolves.toMatchObject({ ok: false, code: "invalid_signature" });
  });

  it("rejects an old or repeated sequence before consuming its nonce", async () => {
    const consume = vi.fn(async () => true);
    await expect(verifyGatewayRequest(fixture({
      sequence: 4,
      nonceStore: { consume },
    }))).resolves.toMatchObject({ ok: false, code: "sequence_not_monotonic" });
    expect(consume).not.toHaveBeenCalled();
  });

  it("rejects malformed signatures and public keys without exposing their values", async () => {
    for (const overrides of [
      { signature: "not-a-signature" },
      { publicKey: "not-a-public-key" },
      { nonce: "" },
      { bodyDigest: "sha256:short" },
    ]) {
      const result = await verifyGatewayRequest(fixture(overrides));
      expect(result).toEqual({ ok: false, code: "invalid_signature" });
    }
  });

  it("does not report success when the nonce store fails", async () => {
    await expect(verifyGatewayRequest(fixture({
      nonceStore: {
        consume: async () => {
          throw new Error("fixture nonce store unavailable");
        },
      },
    }))).resolves.toMatchObject({ ok: false, code: "invalid_signature" });
  });

  it("uses a domain-separated canonical request and SHA-256 body digest", () => {
    expect(gatewayRequestSigningMessage({
      method: "post",
      path: "/api/gateway/events",
      bodyDigest: `sha256:${"a".repeat(64)}`,
      timestamp: "2026-10-28T10:00:00.000Z",
      nonce: "nonce-0000000001",
      sequence: 5,
    })).toBe([
      "humanthread-gateway-request-v1",
      "POST",
      "/api/gateway/events",
      `sha256:${"a".repeat(64)}`,
      "2026-10-28T10:00:00.000Z",
      "nonce-0000000001",
      "5",
    ].join("\n"));
    expect(gatewayRequestBodyDigest("")).toMatch(/^sha256:[a-f0-9]{64}$/u);
  });

  it("verifies an empty-body GET using the signed path and query", async () => {
    const path = "/api/gateway/project-bindings?companyId=company_a";
    const canonical = {
      method: "GET",
      path,
      bodyDigest: gatewayRequestBodyDigest(""),
      timestamp: "2026-10-28T10:00:00.000Z",
      nonce: "nonce-get-0000000001",
      sequence: 5,
    };
    const signature = sign(
      null,
      Buffer.from(gatewayRequestSigningMessage(canonical), "utf8"),
      keys.privateKey,
    ).toString("base64url");

    await expect(verifyGatewayRequest({
      ...canonical,
      publicKey,
      signature,
      lastSequence: 4,
      now,
      nonceStore: { consume: async () => true },
    })).resolves.toEqual({ ok: true, nextSequence: 5 });
  });

  it("rejects path traversal and non-canonical method/path before nonce consumption", async () => {
    for (const overrides of [
      { path: "/api/gateway/../admin" },
      { path: "/api/gateway/project-bindings?companyId=company_a#fragment" },
      { path: "api/gateway/events" },
      { method: "POST\nGET" },
    ]) {
      const consume = vi.fn(async () => true);
      await expect(verifyGatewayRequest(fixture({
        ...overrides,
        nonceStore: { consume },
      }))).resolves.toEqual({ ok: false, code: "invalid_signature" });
      expect(consume).not.toHaveBeenCalled();
    }
  });
});
