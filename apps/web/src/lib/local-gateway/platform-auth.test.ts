import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { gatewayRequestBodyDigest, gatewayRequestSigningMessage } from "./device-auth";
import { authenticateGatewayPlatformRequest } from "./platform-auth";

const NOW = new Date("2026-10-28T12:00:00.000Z");
const GATEWAY_ID = "a".repeat(32);
const COMPANY_ID = "company_a";
const keys = generateKeyPairSync("ed25519");
const publicKey = keys.publicKey.export({ format: "pem", type: "spki" }).toString();

function fixture() {
  const node = {
    id: GATEWAY_ID,
    haGroupId: "b".repeat(32),
    companyDigest: "4".repeat(32),
    publicKey,
    status: "online",
    lastSequence: 4,
  };
  const nonces = new Set<string>();
  const tx = {
    gatewayRequestNonce: {
      create: vi.fn(async ({ data }: { data: { nonceHash: string } }) => {
        if (nonces.has(data.nonceHash)) throw Object.assign(new Error("duplicate"), { code: "P2002" });
        nonces.add(data.nonceHash);
        return data;
      }),
    },
    gatewayNode: {
      findUnique: vi.fn(async () => node),
      updateMany: vi.fn(async ({ where, data }: { where: { lastSequence: number }; data: { lastSequence: number } }) => {
        if (node.lastSequence !== where.lastSequence) return { count: 0 };
        node.lastSequence = data.lastSequence;
        return { count: 1 };
      }),
    },
  };
  return {
    node,
    nonces,
    dependencies: {
      db: {
        $transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx)),
      },
      now: () => NOW,
      companyDigest: (companyId: string) => companyId === COMPANY_ID ? node.companyDigest : "5".repeat(32),
    },
  };
}

function signedRequest(overrides: {
  body?: string;
  signedBody?: string;
  sequence?: number;
  nonce?: string;
  timestamp?: string;
  companyId?: string;
  signatureNonce?: string;
  requestQuery?: string;
  signedQuery?: string;
} = {}) {
  const body = overrides.body ?? JSON.stringify({ companyId: overrides.companyId ?? COMPANY_ID, status: "online" });
  const signedBody = overrides.signedBody ?? body;
  const canonical = {
    method: "POST",
    path: `/api/gateway/heartbeat${overrides.signedQuery ?? ""}`,
    bodyDigest: gatewayRequestBodyDigest(signedBody),
    timestamp: overrides.timestamp ?? "2026-10-28T12:00:00.000Z",
    nonce: overrides.signatureNonce ?? overrides.nonce ?? "nonce-0000000001",
    sequence: overrides.sequence ?? 5,
  };
  const signature = sign(
    null,
    Buffer.from(gatewayRequestSigningMessage(canonical), "utf8"),
    keys.privateKey,
  ).toString("base64url");
  return {
    request: new Request(`https://platform.example/api/gateway/heartbeat${overrides.requestQuery ?? overrides.signedQuery ?? ""}`, {
      method: canonical.method,
      headers: {
        "content-type": "application/json",
        "x-gateway-id": GATEWAY_ID,
        "x-gateway-timestamp": canonical.timestamp,
        "x-gateway-nonce": overrides.nonce ?? canonical.nonce,
        "x-gateway-sequence": String(canonical.sequence),
        "x-gateway-signature": signature,
      },
      body,
    }),
    body,
  };
}

describe("platform gateway request authentication", () => {
  it("accepts a strict signed request and atomically advances the sequence", async () => {
    const state = fixture();
    const input = signedRequest();

    await expect(authenticateGatewayPlatformRequest({
      request: input.request,
      body: input.body,
      companyId: COMPANY_ID,
    }, state.dependencies as never)).resolves.toMatchObject({
      ok: true,
      gatewayId: GATEWAY_ID,
      companyDigest: state.node.companyDigest,
      sequence: 5,
    });
    expect(state.node.lastSequence).toBe(5);
    expect(state.nonces).toHaveLength(1);
  });

  it("retries a serialization conflict without replaying the nonce from the aborted attempt", async () => {
    const state = fixture();
    const input = signedRequest();
    const transaction = vi.mocked(state.dependencies.db.$transaction);
    const execute = transaction.getMockImplementation()!;
    transaction
      .mockRejectedValueOnce(Object.assign(new Error("write conflict"), { code: "P2034" }))
      .mockImplementationOnce(execute);

    await expect(authenticateGatewayPlatformRequest({
      request: input.request,
      body: input.body,
      companyId: COMPANY_ID,
    }, state.dependencies as never)).resolves.toMatchObject({
      ok: true,
      sequence: 5,
    });
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(state.node.lastSequence).toBe(5);
    expect(state.nonces).toHaveLength(1);
  });

  it("stops retrying after two serialization conflicts", async () => {
    const state = fixture();
    const input = signedRequest();
    const transaction = vi.mocked(state.dependencies.db.$transaction);
    transaction.mockImplementation(async () => {
      throw Object.assign(new Error("write conflict"), { code: "P2034" });
    });

    await expect(authenticateGatewayPlatformRequest({
      request: input.request,
      body: input.body,
      companyId: COMPANY_ID,
    }, state.dependencies as never)).rejects.toMatchObject({ code: "P2034" });
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it("rejects a replayed nonce, stale sequence and tampered body", async () => {
    for (const setup of ["nonce", "sequence", "body"] as const) {
      const state = fixture();
      const first = signedRequest();
      await authenticateGatewayPlatformRequest({
        request: first.request,
        body: first.body,
        companyId: COMPANY_ID,
      }, state.dependencies as never);
      const replay = setup === "nonce"
        ? signedRequest({ sequence: 6, nonce: "nonce-0000000001", signatureNonce: "nonce-0000000001" })
        : setup === "sequence"
          ? signedRequest({ sequence: 5, nonce: "nonce-0000000002" })
          : signedRequest({
              body: `${first.body} `,
              signedBody: first.body,
              sequence: 6,
              nonce: "nonce-0000000003",
            });

      await expect(authenticateGatewayPlatformRequest({
        request: replay.request,
        body: replay.body,
        companyId: COMPANY_ID,
      }, state.dependencies as never)).resolves.toMatchObject({ ok: false });
    }
  });

  it("rejects a company mismatch before consuming the request nonce", async () => {
    const state = fixture();
    const input = signedRequest();

    await expect(authenticateGatewayPlatformRequest({
      request: input.request,
      body: input.body,
      companyId: "company_b",
    }, state.dependencies as never)).resolves.toEqual({
      ok: false,
      code: "gateway_company_mismatch",
    });
    expect(state.nonces).toHaveLength(0);
  });

  it("rejects a signed request whose query string changed in transit", async () => {
    const state = fixture();
    const input = signedRequest({
      requestQuery: "?companyId=company_b",
      signedQuery: "?companyId=company_a",
    });

    await expect(authenticateGatewayPlatformRequest({
      request: input.request,
      body: input.body,
      companyId: COMPANY_ID,
    }, state.dependencies as never)).resolves.toEqual({
      ok: false,
      code: "invalid_signature",
    });
    expect(state.nonces).toHaveLength(0);
  });
});
