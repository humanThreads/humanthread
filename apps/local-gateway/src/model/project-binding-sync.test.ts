import { generateKeyPairSync, sign, verify } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import {
  fetchGatewayProjectBindings,
  syncProjectBindings,
} from "./project-binding-sync";

const keys = generateKeyPairSync("ed25519");
const publicKey = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
const COMPANY = "company-a";
const HA = "a".repeat(32);
const GATEWAY = "c".repeat(32);
const NOW = new Date("2026-11-02T10:00:00.000Z");
const EMPTY_DIGEST = "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function signedDatabase(lastSequence = 7) {
  const values = new Map([["platform.lastSequence", String(lastSequence)]]);
  return {
    values,
    database: {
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
    },
  };
}

describe("signed gateway project binding client", () => {
  it("signs the exact query and accepts only this gateway scope", async () => {
    let captured: { url: URL; init: RequestInit } | undefined;
    const fetchMock = vi.fn(async (url: URL, init: RequestInit) => {
      captured = { url, init };
      return Response.json({
        ok: true,
        result: [{
          projectId: "project-a",
          name: "交付平台",
          configVersion: 2,
          credentialRequirements: [{
            name: "DATABASE_URL",
            purpose: "database",
            executionTargets: ["worker"],
            status: "missing",
            revision: 2,
            sourceType: "humanthread",
            reference: "DATABASE_URL",
          }],
        }],
      });
    });
    const result = await fetchGatewayProjectBindings({
      platformUrl: "https://platform.internal",
      companyId: COMPANY,
      haGroupId: HA,
      gatewayId: GATEWAY,
      database: signedDatabase().database,
      privateKey: keys.privateKey,
      fetch: fetchMock,
      now: () => NOW,
      nonce: () => "nonce-project-bindings",
    });

    expect(result).toEqual({
      ok: true,
      projects: [{
        projectId: "project-a",
        name: "交付平台",
        configVersion: 2,
        credentialRequirements: [{
          name: "DATABASE_URL",
          purpose: "database",
          executionTargets: ["worker"],
          status: "missing",
          revision: 2,
          sourceType: "humanthread",
          reference: "DATABASE_URL",
        }],
      }],
    });
    expect(captured?.url.toString()).toBe(
      "https://platform.internal/api/gateway/project-bindings?companyId=company-a",
    );
    const signatureMessage = [
      "humanthread-gateway-request-v1",
      "GET",
      `${captured!.url.pathname}${captured!.url.search}`,
      EMPTY_DIGEST,
      NOW.toISOString(),
      "nonce-project-bindings",
      "8",
    ].join("\n");
    expect(verify(
      null,
      Buffer.from(signatureMessage),
      publicKey,
      Buffer.from(new Headers(captured?.init.headers).get("x-gateway-signature") ?? "", "base64url"),
    )).toBe(true);
  });

  it("rejects a response containing another company or HA scope", async () => {
    const result = await fetchGatewayProjectBindings({
      platformUrl: "https://platform.internal",
      companyId: COMPANY,
      haGroupId: HA,
      gatewayId: GATEWAY,
      database: signedDatabase().database,
      privateKey: keys.privateKey,
      fetch: vi.fn(async () => Response.json({
        ok: true,
        result: [{
          projectId: "project-a",
          name: "交付平台",
          configVersion: 2,
          companyId: "company-b",
          haGroupId: "b".repeat(32),
        }],
      })),
      now: () => NOW,
      nonce: () => "nonce-project-scope",
    });

    expect(result).toEqual({ ok: false, code: "platform_response_invalid", projects: [] });
  });

  it("defaults omitted credential requirements to an empty array during rolling upgrades", async () => {
    const result = await fetchGatewayProjectBindings({
      platformUrl: "https://platform.internal",
      companyId: COMPANY,
      haGroupId: HA,
      gatewayId: GATEWAY,
      database: signedDatabase().database,
      privateKey: keys.privateKey,
      fetch: vi.fn(async () => Response.json({
        ok: true,
        result: [{ projectId: "project-a", name: "交付平台", configVersion: 2 }],
      })),
      now: () => NOW,
      nonce: () => "nonce-project-default",
    });

    expect(result).toEqual({
      ok: true,
      projects: [{
        projectId: "project-a",
        name: "交付平台",
        configVersion: 2,
        credentialRequirements: [],
      }],
    });
  });

  it("rejects credential requirements that contain secret fields", async () => {
    const result = await fetchGatewayProjectBindings({
      platformUrl: "https://platform.internal",
      companyId: COMPANY,
      haGroupId: HA,
      gatewayId: GATEWAY,
      database: signedDatabase().database,
      privateKey: keys.privateKey,
      fetch: vi.fn(async () => Response.json({
        ok: true,
        result: [{
          projectId: "project-a",
          name: "交付平台",
          configVersion: 2,
          credentialRequirements: [{
            name: "DATABASE_URL",
            purpose: "database",
            executionTargets: ["worker"],
            status: "missing",
            revision: 2,
            sourceType: "humanthread",
            reference: "DATABASE_URL",
            value: "must-not-cross-boundary",
          }],
        }],
      })),
      now: () => NOW,
      nonce: () => "nonce-project-secret",
    });

    expect(result).toEqual({ ok: false, code: "platform_response_invalid", projects: [] });
  });

  it("fails closed on network errors and non-2xx responses", async () => {
    const offline = await fetchGatewayProjectBindings({
      platformUrl: "https://platform.internal",
      companyId: COMPANY,
      haGroupId: HA,
      gatewayId: GATEWAY,
      database: signedDatabase().database,
      privateKey: keys.privateKey,
      fetch: vi.fn(async () => { throw new Error("offline"); }),
      now: () => NOW,
      nonce: () => "nonce-offline",
    });
    const rejected = await fetchGatewayProjectBindings({
      platformUrl: "https://platform.internal",
      companyId: COMPANY,
      haGroupId: HA,
      gatewayId: GATEWAY,
      database: signedDatabase().database,
      privateKey: keys.privateKey,
      fetch: vi.fn(async () => Response.json({ ok: false }, { status: 503 })),
      now: () => NOW,
      nonce: () => "nonce-rejected",
    });
    expect(offline).toEqual({ ok: false, code: "platform_unreachable", projects: [] });
    expect(rejected).toEqual({ ok: false, code: "platform_rejected", projects: [] });
  });

  it("replaces the local project projection with the complete credential requirements", async () => {
    const replace = vi.fn(async () => undefined);
    const result = await syncProjectBindings({
      database: signedDatabase().database,
      platformUrl: "https://platform.internal",
      companyId: COMPANY,
      haGroupId: HA,
      gatewayId: GATEWAY,
      privateKey: keys.privateKey,
      replace,
      fetch: vi.fn(async () => Response.json({
        ok: true,
        result: [{
          projectId: "project-a",
          name: "交付平台",
          configVersion: 2,
          credentialRequirements: [{
            name: "DATABASE_URL",
            purpose: "database",
            executionTargets: ["worker"],
            status: "missing",
            revision: 2,
            sourceType: "humanthread",
            reference: "DATABASE_URL",
          }],
        }],
      })),
      now: () => NOW,
      nonce: () => "nonce-sync",
    });

    expect(result).toEqual({ synced: true, count: 1 });
    expect(replace).toHaveBeenCalledWith([expect.objectContaining({
      projectId: "project-a",
      credentialRequirements: [expect.objectContaining({ name: "DATABASE_URL", revision: 2 })],
    })]);
  });
});
