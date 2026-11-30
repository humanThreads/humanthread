import { generateKeyPairSync } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  attestLaunchTicket,
  consumeLaunchTicket,
  issueLaunchGrant,
  launchTicketSigningMessage,
  type LaunchGrantClaims,
} from "./launch-ticket";

function fixture(overrides: Partial<LaunchGrantClaims> = {}) {
  const platformKeys = generateKeyPairSync("ed25519");
  const gatewayKeys = generateKeyPairSync("ed25519");
  const claims: LaunchGrantClaims = {
    version: 1,
    jti: "ticket-0123456789abcdef",
    audience: "gateway",
    userId: "user-1",
    companyId: "company-1",
    haGroupId: "a".repeat(32),
    nodeId: "b".repeat(32),
    purpose: "admin",
    path: "/",
    issuedAt: "2026-11-01T08:00:00.000Z",
    expiresAt: "2026-11-01T08:01:00.000Z",
    ...overrides,
  };
  return {
    platformKeys: {
      privateKey: platformKeys.privateKey,
      publicKey: platformKeys.publicKey,
    },
    gatewayKeys: {
      privateKey: gatewayKeys.privateKey,
      publicKey: gatewayKeys.publicKey,
    },
    claims,
  };
}

describe("gateway launch tickets", () => {
  it("issues a short-lived signed ticket for one platform administrator", () => {
    const { platformKeys, gatewayKeys, claims } = fixture();
    const ticket = attestLaunchTicket(issueLaunchGrant(claims, platformKeys.privateKey), gatewayKeys.privateKey);
    expect(ticket).toMatch(/^htlt\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u);
    expect(ticket).not.toContain("user-1");
    expect(ticket).not.toContain("company-1");
    expect(ticket).not.toContain("admin");
    expect(ticket.length).toBeLessThan(4_096);
  });

  it("consumes a valid ticket once for the exact gateway scope", () => {
    const { platformKeys, gatewayKeys, claims } = fixture();
    const ticket = attestLaunchTicket(issueLaunchGrant(claims, platformKeys.privateKey), gatewayKeys.privateKey);
    const store = memoryTicketStore();
    const expected = {
      companyId: claims.companyId,
      haGroupId: claims.haGroupId,
      nodeId: claims.nodeId,
      purpose: "admin" as const,
      now: new Date("2026-11-01T08:00:30.000Z"),
    };

    expect(consumeLaunchTicket({
      ticket,
      platformPublicKey: platformKeys.publicKey,
      gatewayPublicKey: gatewayKeys.publicKey,
      store,
      ...expected,
    })).toMatchObject({
      ok: true,
      claims: { userId: "user-1", path: "/" },
    });
    expect(consumeLaunchTicket({
      ticket,
      platformPublicKey: platformKeys.publicKey,
      gatewayPublicKey: gatewayKeys.publicKey,
      store,
      ...expected,
    })).toEqual({
      ok: false,
      code: "launch_ticket_consumed",
    });
  });

  it("rejects expired, tampered, and cross-tenant tickets", () => {
    const { platformKeys, gatewayKeys, claims } = fixture();
    const ticket = attestLaunchTicket(issueLaunchGrant(claims, platformKeys.privateKey), gatewayKeys.privateKey);
    const expected = {
      companyId: claims.companyId,
      haGroupId: claims.haGroupId,
      nodeId: claims.nodeId,
      purpose: "admin" as const,
    };

    expect(consumeLaunchTicket({
      ticket,
      platformPublicKey: platformKeys.publicKey,
      gatewayPublicKey: gatewayKeys.publicKey,
      store: memoryTicketStore(),
      now: new Date("2026-11-01T08:01:01.000Z"),
      ...expected,
    })).toEqual({ ok: false, code: "launch_ticket_expired" });

    const [prefix, payload, platformSignature, gatewaySignature] = ticket.split(".") as [
      string,
      string,
      string,
      string,
    ];
    const changedClaims = Buffer.from(JSON.stringify({ ...claims, userId: "user-2" }), "utf8").toString("base64url");
    const tampered = `${prefix}.${changedClaims}.${platformSignature}.${gatewaySignature}`;
    expect(consumeLaunchTicket({
      ticket: tampered,
      platformPublicKey: platformKeys.publicKey,
      gatewayPublicKey: gatewayKeys.publicKey,
      store: memoryTicketStore(),
      now: new Date("2026-11-01T08:00:30.000Z"),
      ...expected,
    })).toEqual({ ok: false, code: "launch_ticket_invalid" });

    expect(consumeLaunchTicket({
      ticket,
      platformPublicKey: platformKeys.publicKey,
      gatewayPublicKey: gatewayKeys.publicKey,
      store: memoryTicketStore(),
      now: new Date("2026-11-01T08:00:30.000Z"),
      ...expected,
      companyId: "company-2",
    })).toEqual({ ok: false, code: "launch_ticket_scope_mismatch" });
  });

  it("requires both the platform grant signature and the gateway attestation", () => {
    const { platformKeys, gatewayKeys, claims } = fixture();
    const grant = issueLaunchGrant(claims, platformKeys.privateKey);
    const wrongPlatformKeys = generateKeyPairSync("ed25519");
    const wrongGatewayKeys = generateKeyPairSync("ed25519");
    const expected = {
      companyId: claims.companyId,
      haGroupId: claims.haGroupId,
      nodeId: claims.nodeId,
      purpose: "admin" as const,
      now: new Date("2026-11-01T08:00:30.000Z"),
    };

    expect(consumeLaunchTicket({
      ticket: attestLaunchTicket(grant, gatewayKeys.privateKey),
      platformPublicKey: wrongPlatformKeys.publicKey,
      gatewayPublicKey: gatewayKeys.publicKey,
      store: memoryTicketStore(),
      ...expected,
    })).toEqual({ ok: false, code: "launch_ticket_invalid" });

    expect(consumeLaunchTicket({
      ticket: attestLaunchTicket(grant, wrongGatewayKeys.privateKey),
      platformPublicKey: platformKeys.publicKey,
      gatewayPublicKey: gatewayKeys.publicKey,
      store: memoryTicketStore(),
      ...expected,
    })).toEqual({ ok: false, code: "launch_ticket_invalid" });
  });

  it("binds the ticket to the target node and management path", () => {
    const { platformKeys, gatewayKeys, claims } = fixture({ path: "/settings" });
    const ticket = attestLaunchTicket(issueLaunchGrant(claims, platformKeys.privateKey), gatewayKeys.privateKey);
    const expected = {
      ticket,
      platformPublicKey: platformKeys.publicKey,
      gatewayPublicKey: gatewayKeys.publicKey,
      store: memoryTicketStore(),
      companyId: claims.companyId,
      haGroupId: claims.haGroupId,
      nodeId: claims.nodeId,
      purpose: "admin" as const,
      now: new Date("2026-11-01T08:00:30.000Z"),
    };

    expect(consumeLaunchTicket({ ...expected, nodeId: "c".repeat(32) }))
      .toEqual({ ok: false, code: "launch_ticket_scope_mismatch" });
    expect(consumeLaunchTicket({ ...expected, path: "/" }))
      .toEqual({ ok: false, code: "launch_ticket_scope_mismatch" });
  });

  it("accepts a project management return path only when it exactly matches", () => {
    const { platformKeys, gatewayKeys, claims } = fixture({ path: "/?projectId=project-1" });
    const ticket = attestLaunchTicket(issueLaunchGrant(claims, platformKeys.privateKey), gatewayKeys.privateKey);
    const expected = {
      ticket,
      platformPublicKey: platformKeys.publicKey,
      gatewayPublicKey: gatewayKeys.publicKey,
      store: memoryTicketStore(),
      companyId: claims.companyId,
      haGroupId: claims.haGroupId,
      nodeId: claims.nodeId,
      purpose: "admin" as const,
      now: new Date("2026-11-01T08:00:30.000Z"),
      path: "/?projectId=project-1",
    };

    expect(consumeLaunchTicket(expected)).toMatchObject({ ok: true, claims: { path: "/?projectId=project-1" } });
    expect(consumeLaunchTicket({ ...expected, store: memoryTicketStore(), path: "/" }))
      .toEqual({ ok: false, code: "launch_ticket_scope_mismatch" });
  });

  it("rejects tickets longer than sixty seconds and non-admin purposes", () => {
    const { platformKeys, claims } = fixture({ expiresAt: "2026-11-01T08:02:00.000Z" });
    expect(() => issueLaunchGrant(claims, platformKeys.privateKey)).toThrow(/60 seconds/u);

    const { platformKeys: otherKeys, claims: otherClaims } = fixture({ purpose: "worker" as never });
    expect(() => issueLaunchGrant(otherClaims, otherKeys.privateKey)).toThrow(/purpose/u);
  });

  it("keeps the canonical message stable across platform and gateway", () => {
    const { claims } = fixture();
    expect(launchTicketSigningMessage(claims)).toContain("humanthread-gateway-launch-ticket-v1");
    expect(launchTicketSigningMessage(claims)).toContain(claims.jti);
  });
});

function memoryTicketStore() {
  const consumed = new Set<string>();
  return {
    consume(jti: string, expiresAt: Date) {
      expect(expiresAt).toBeInstanceOf(Date);
      if (consumed.has(jti)) return false;
      consumed.add(jti);
      return true;
    },
  };
}
