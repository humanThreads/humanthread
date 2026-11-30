import { describe, expect, it } from "vitest";

import {
  authorizeProxyRequest,
  compareProxyReadModels,
  proxyPurposeForMethod,
  proxyReadModelsEquivalent,
  type ProxyTicketClaims,
} from "./proxy-auth";

const NOW = new Date("2026-11-02T10:00:00.000Z");
const COMPANY = "company-1";
const GROUP = "a".repeat(32);
const NODE = "b".repeat(32);

function ticket(overrides: Partial<ProxyTicketClaims> = {}): ProxyTicketClaims {
  return {
    version: 1,
    jti: "ticket-0123456789abcdef",
    audience: "gateway",
    userId: "user-1",
    companyId: COMPANY,
    haGroupId: GROUP,
    nodeId: NODE,
    purpose: "html",
    path: "/workers?tab=1",
    issuedAt: "2026-11-02T09:59:30.000Z",
    expiresAt: "2026-11-02T10:00:30.000Z",
    ...overrides,
  };
}

function session(overrides: Partial<{ userId: string; companyId: string }> = {}) {
  return { userId: "user-1", companyId: COMPANY, ...overrides };
}

function authorize(overrides: Record<string, unknown> = {}) {
  return authorizeProxyRequest({
    platformSession: session(),
    ticket: ticket(),
    companyId: COMPANY,
    haGroupId: GROUP,
    method: "GET",
    path: "/workers?tab=1",
    purpose: "html",
    now: NOW,
    ...overrides,
  } as Parameters<typeof authorizeProxyRequest>[0]);
}

describe("platform proxy authorization", () => {
  it("allows the exact session tenant group purpose path and method", () => {
    expect(authorize({ directAvailable: true })).toMatchObject({
      allowed: true,
      status: "direct",
    });
    expect(authorize({ directAvailable: false })).toMatchObject({
      allowed: true,
      status: "proxied",
    });
  });

  it("rejects cross-company, cross-user, cross-group, path and method mismatches", () => {
    const rejects: Array<{ overrides: Record<string, unknown>; code: string }> = [
      { overrides: { companyId: "company-2" }, code: "proxy_scope_mismatch" },
      { overrides: { platformSession: session({ companyId: "company-2" }) }, code: "proxy_scope_mismatch" },
      { overrides: { platformSession: session({ userId: "user-2" }) }, code: "proxy_scope_mismatch" },
      { overrides: { ticket: ticket({ userId: "user-2" }) }, code: "proxy_scope_mismatch" },
      { overrides: { haGroupId: "c".repeat(32) }, code: "proxy_scope_mismatch" },
      { overrides: { ticket: ticket({ haGroupId: "c".repeat(32) }) }, code: "proxy_scope_mismatch" },
      { overrides: { path: "/admin/db" }, code: "proxy_path_mismatch" },
      { overrides: { ticket: ticket({ path: "/admin/db" }) }, code: "proxy_path_mismatch" },
      { overrides: { method: "POST" }, code: "proxy_method_not_allowed" },
      { overrides: { purpose: "upload" }, code: "proxy_method_not_allowed" },
    ];
    for (const { overrides, code } of rejects) {
      expect(authorize(overrides)).toMatchObject({ allowed: false, status: "unavailable", code });
    }
  });

  it("rejects expiry and replay as stale tickets instead of treating them as fresh", () => {
    expect(authorize({ now: new Date("2026-11-02T10:00:31.000Z") })).toMatchObject({
      allowed: false,
      status: "stale_ticket",
      code: "proxy_ticket_expired",
    });
    expect(authorize({ ticket: ticket({ expiresAt: "2026-11-02T10:00:00.000Z" }) })).toMatchObject({
      allowed: false,
      status: "stale_ticket",
    });
    let accepted = false;
    expect(authorize({ consume: () => accepted })).toMatchObject({
      allowed: false,
      status: "stale_ticket",
      code: "proxy_ticket_replayed",
    });
    accepted = true;
    expect(authorize({ consume: () => accepted })).toMatchObject({ allowed: true });
  });

  it("rejects unsafe and future-dated ticket material", () => {
    for (const path of ["/../admin", "/a\\b", "/a/%2e%2e/b", "//evil.example/x", "/x?token=leak"]) {
      expect(authorize({ path, ticket: ticket({ path }) })).toMatchObject({
        allowed: false,
        status: "unavailable",
        code: "proxy_path_invalid",
      });
    }
    expect(authorize({ ticket: ticket({ issuedAt: "2026-11-02T10:05:00.000Z" }) })).toMatchObject({
      allowed: false,
      status: "unavailable",
      code: "proxy_ticket_invalid",
    });
    expect(authorize({ ticket: ticket({ purpose: "terminal" as never }) })).toMatchObject({
      allowed: false,
      status: "unavailable",
      code: "proxy_ticket_invalid",
    });
  });

  it("derives one purpose per request method", () => {
    expect(proxyPurposeForMethod("GET")).toBe("html");
    expect(proxyPurposeForMethod("HEAD")).toBe("html");
    expect(proxyPurposeForMethod("POST")).toBe("upload");
    expect(proxyPurposeForMethod("PUT")).toBe("upload");
    expect(proxyPurposeForMethod("PATCH")).toBe("upload");
    expect(proxyPurposeForMethod("DELETE")).toBe("admin");
    expect(proxyPurposeForMethod("OPTIONS")).toBe(null);
  });

  it("proves direct and proxied read models stay equivalent", () => {
    const direct = { status: 200, contentType: "text/html; charset=utf-8", body: "<html>workers</html>" };
    expect(proxyReadModelsEquivalent(direct, { ...direct })).toBe(true);
    expect(compareProxyReadModels(direct, { ...direct, body: "<html>other</html>" })).toEqual({
      equivalent: false,
      differences: ["body"],
    });
    expect(compareProxyReadModels(direct, { ...direct, status: 503 })).toEqual({
      equivalent: false,
      differences: ["status"],
    });
  });
});
