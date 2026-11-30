import { generateKeyPairSync } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  PROXY_PURPOSE_METHODS,
  assertSafeProxyPath,
  attestProxyTicket,
  consumeProxyTicket,
  issueProxyTicket,
  isProxyMethodAllowed,
  type ProxyPurpose,
} from "./ticket";
import type { LaunchTicketStore } from "../settings/launch-ticket";

const NOW = new Date("2026-11-02T08:00:00.000Z");

function fixture(overrides: {
  purpose?: ProxyPurpose;
  path?: string;
  companyId?: string;
  haGroupId?: string;
  nodeId?: string;
  userId?: string;
  issuedAt?: string;
  expiresAt?: string;
} = {}) {
  const platformKeys = generateKeyPairSync("ed25519");
  const gatewayKeys = generateKeyPairSync("ed25519");
  const { grant } = issueProxyTicket({
    userId: overrides.userId ?? "user-1",
    companyId: overrides.companyId ?? "company-1",
    haGroupId: overrides.haGroupId ?? "a".repeat(32),
    nodeId: overrides.nodeId ?? "b".repeat(32),
    purpose: overrides.purpose ?? "html",
    path: overrides.path ?? "/workers?tab=1",
    issuedAt: overrides.issuedAt ?? "2026-11-02T07:59:30.000Z",
    expiresAt: overrides.expiresAt ?? "2026-11-02T08:00:30.000Z",
  }, platformKeys.privateKey);
  return {
    grant,
    ticket: attestProxyTicket(grant, gatewayKeys.privateKey),
    platformPublicKey: platformKeys.publicKey,
    gatewayPublicKey: gatewayKeys.publicKey,
    gatewayPrivateKey: gatewayKeys.privateKey,
  };
}

function memoryStore(): LaunchTicketStore & { consumed: string[] } {
  const consumed: string[] = [];
  return {
    consumed,
    consume(jti: string) {
      if (consumed.includes(jti)) return false;
      consumed.push(jti);
      return true;
    },
  };
}

function consumeInput(
  fixtureValue: ReturnType<typeof fixture>,
  overrides: Record<string, unknown> = {},
) {
  return {
    ticket: fixtureValue.ticket,
    platformPublicKey: fixtureValue.platformPublicKey,
    gatewayPublicKey: fixtureValue.gatewayPublicKey,
    store: memoryStore(),
    companyId: "company-1",
    haGroupId: "a".repeat(32),
    nodeId: "b".repeat(32),
    userId: "user-1",
    purpose: "html" as ProxyPurpose,
    method: "GET",
    path: "/workers?tab=1",
    now: NOW,
    ...overrides,
  };
}

describe("gateway proxy tickets", () => {
  it("issues a 60 second single-use ticket carrying purpose and path but no plaintext scope", () => {
    const value = fixture();
    expect(value.grant).toMatch(/^htlt\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u);
    expect(value.ticket).toMatch(/^htlt\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u);
    for (const secret of ["user-1", "company-1", "html", "workers"]) {
      expect(value.ticket).not.toContain(secret);
    }
    expect(value.ticket.length).toBeLessThan(8_192);
  });

  it("documents one method policy per purpose", () => {
    for (const purpose of Object.keys(PROXY_PURPOSE_METHODS) as ProxyPurpose[]) {
      expect(PROXY_PURPOSE_METHODS[purpose].length).toBeGreaterThan(0);
      expect(PROXY_PURPOSE_METHODS[purpose]).not.toContain("TRACE");
    }
    expect(isProxyMethodAllowed("html", "GET")).toBe(true);
    expect(isProxyMethodAllowed("html", "POST")).toBe(false);
    expect(isProxyMethodAllowed("upload", "POST")).toBe(true);
    expect(isProxyMethodAllowed("download", "GET")).toBe(true);
    expect(isProxyMethodAllowed("callback", "POST")).toBe(true);
    expect(isProxyMethodAllowed("admin", "DELETE")).toBe(true);
    expect(isProxyMethodAllowed("html", "get")).toBe(false);
  });

  it("rejects traversal, absolute and credential-bearing proxy paths", () => {
    for (const path of [
      "",
      "workers",
      "//evil.example/workers",
      "https://evil.example/workers",
      "/../admin",
      "/workers/../../admin",
      "/workers/%2e%2e/admin",
      "/workers/%2E%2E/admin",
      "/workers\\..\\admin",
      "/workers/%5c..%5cadmin",
      "/workers/\u0000",
      "/workers?ticket=htlt.abc",
      "/workers?token=abc",
      "/workers?grant=abc",
      `/${"a".repeat(600)}`,
    ]) {
      expect(() => assertSafeProxyPath(path)).toThrow(expect.objectContaining({ code: "proxy_path_invalid" }));
    }
    expect(assertSafeProxyPath("/workers?tab=1")).toBe("/workers?tab=1");
    expect(assertSafeProxyPath("/")).toBe("/");
  });

  it("consumes a valid ticket once for the exact tenant user purpose path and method", () => {
    const value = fixture();
    const store = memoryStore();
    const valid = consumeInput(value, { store });

    expect(consumeProxyTicket(valid)).toMatchObject({
      ok: true,
      claims: {
        userId: "user-1",
        companyId: "company-1",
        purpose: "html",
        path: "/workers?tab=1",
      },
    });
    expect(consumeProxyTicket({ ...valid, store })).toEqual({
      ok: false,
      code: "launch_ticket_consumed",
    });
    expect(store.consumed).toHaveLength(1);
  });

  it("rejects every crossed scope without burning the ticket", () => {
    const value = fixture();
    const store = memoryStore();
    const crossScope: Array<Record<string, unknown>> = [
      { companyId: "company-2" },
      { haGroupId: "c".repeat(32) },
      { nodeId: "d".repeat(32) },
      { userId: "user-2" },
      { purpose: "admin" },
      { path: "/admin/db" },
      { method: "POST" },
      { now: new Date("2026-11-02T08:00:31.000Z") },
    ];

    for (const overrides of crossScope) {
      const result = consumeProxyTicket(consumeInput(value, { ...overrides, store }));
      expect(result.ok).toBe(false);
      expect([
        "launch_ticket_scope_mismatch",
        "launch_ticket_method_not_allowed",
        "launch_ticket_expired",
      ]).toContain(result.ok ? "" : result.code);
    }
    // A rejected request must leave the one-time ticket usable exactly once.
    expect(store.consumed).toHaveLength(0);
    expect(consumeProxyTicket(consumeInput(value, { store }))).toMatchObject({ ok: true });
  });

  it("rejects expired and tampered tickets with stable codes", () => {
    const value = fixture();
    expect(consumeProxyTicket(consumeInput(value, {
      now: new Date("2026-11-02T08:00:31.000Z"),
    }))).toEqual({ ok: false, code: "launch_ticket_expired" });

    const [, payload, platformSignature, gatewaySignature] = value.ticket.split(".") as [
      string,
      string,
      string,
      string,
    ];
    const changed = Buffer.from(JSON.stringify({
      version: 1,
      jti: "ticket-0123456789abcdef",
      audience: "gateway",
      userId: "user-9",
      companyId: "company-1",
      haGroupId: "a".repeat(32),
      nodeId: "b".repeat(32),
      purpose: "html",
      path: "/workers?tab=1",
      issuedAt: "2026-11-02T07:59:30.000Z",
      expiresAt: "2026-11-02T08:00:30.000Z",
    }), "utf8").toString("base64url");
    expect(consumeProxyTicket(consumeInput(value, {
      ticket: `htlt.${changed}.${platformSignature}.${gatewaySignature}`,
    }))).toEqual({ ok: false, code: "launch_ticket_invalid" });
  });

  it("rejects unsupported purposes and over-long lifetimes at issue time", () => {
    const keys = generateKeyPairSync("ed25519");
    expect(() => issueProxyTicket({
      userId: "user-1",
      companyId: "company-1",
      haGroupId: "a".repeat(32),
      nodeId: "b".repeat(32),
      purpose: "terminal" as ProxyPurpose,
      path: "/",
      issuedAt: "2026-11-02T07:59:30.000Z",
      expiresAt: "2026-11-02T08:00:30.000Z",
    }, keys.privateKey)).toThrow(/purpose/u);
    expect(() => issueProxyTicket({
      userId: "user-1",
      companyId: "company-1",
      haGroupId: "a".repeat(32),
      nodeId: "b".repeat(32),
      purpose: "html",
      path: "/",
      issuedAt: "2026-11-02T07:58:00.000Z",
      expiresAt: "2026-11-02T08:00:30.000Z",
    }, keys.privateKey)).toThrow(/lifetime/u);
  });
});
