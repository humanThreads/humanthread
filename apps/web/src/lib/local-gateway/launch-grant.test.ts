import { generateKeyPairSync, verify } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  gatewayLaunchSigningMessage,
  issueGatewayLaunchGrant,
  issueGatewayProxyGrant,
} from "./launch-grant";

describe("gateway launch grant", () => {
  it("issues a one-minute platform-signed grant bound to one gateway node", () => {
    const keys = generateKeyPairSync("ed25519");
    const { grant, claims } = issueGatewayLaunchGrant({
      userId: "user_1",
      companyId: "company_1",
      haGroupId: "a".repeat(32),
      nodeId: "b".repeat(32),
      issuedAt: "2026-11-01T08:00:00.000Z",
      expiresAt: "2026-11-01T08:01:00.000Z",
      jti: "fixture-ticket-0123456789",
    }, keys.privateKey);

    expect(grant).toMatch(/^htlt\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u);
    expect(claims).toMatchObject({
      purpose: "admin",
      path: "/",
      companyId: "company_1",
      haGroupId: "a".repeat(32),
      nodeId: "b".repeat(32),
    });
    const [, , signature] = grant.split(".");
    expect(verify(
      null,
      Buffer.from(gatewayLaunchSigningMessage(claims), "utf8"),
      keys.publicKey,
      Buffer.from(signature!, "base64url"),
    )).toBe(true);
  });

  it("rejects grants longer than sixty seconds", () => {
    const keys = generateKeyPairSync("ed25519");
    expect(() => issueGatewayLaunchGrant({
      userId: "user_1",
      companyId: "company_1",
      haGroupId: "a".repeat(32),
      nodeId: "b".repeat(32),
      issuedAt: "2026-11-01T08:00:00.000Z",
      expiresAt: "2026-11-01T08:01:01.000Z",
    }, keys.privateKey)).toThrow(/60 seconds/u);
  });

  it("keeps the management ticket destination fixed", () => {
    const keys = generateKeyPairSync("ed25519");
    const { claims } = issueGatewayLaunchGrant({
      userId: "user_1",
      companyId: "company_1",
      haGroupId: "a".repeat(32),
      nodeId: "b".repeat(32),
      issuedAt: "2026-11-01T08:00:00.000Z",
      expiresAt: "2026-11-01T08:01:00.000Z",
      jti: "fixture-ticket-0123456789",
    }, keys.privateKey);

    expect(claims.path).toBe("/");
  });

  it("rejects a caller-supplied management destination", () => {
    const keys = generateKeyPairSync("ed25519");

    const input = {
      userId: "user_1",
      companyId: "company_1",
      haGroupId: "a".repeat(32),
      nodeId: "b".repeat(32),
      path: "/?projectId=project_1",
      issuedAt: "2026-11-01T08:00:00.000Z",
      expiresAt: "2026-11-01T08:01:00.000Z",
    };
    expect(() => issueGatewayLaunchGrant(input as never, keys.privateKey)).toThrow(/destination/u);
  });
});

describe("gateway proxy grant", () => {
  it("issues purpose and path scoped grants with the same canonical signature", () => {
    const keys = generateKeyPairSync("ed25519");
    const { grant, claims } = issueGatewayProxyGrant({
      userId: "user_1",
      companyId: "company_1",
      haGroupId: "a".repeat(32),
      nodeId: "b".repeat(32),
      purpose: "html",
      path: "/workers?tab=1",
      issuedAt: "2026-11-01T08:00:00.000Z",
      expiresAt: "2026-11-01T08:01:00.000Z",
      jti: "fixture-proxy-0123456789",
    }, keys.privateKey);

    expect(grant).toMatch(/^htlt\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u);
    expect(claims).toMatchObject({ purpose: "html", path: "/workers?tab=1" });
    const [, , signature] = grant.split(".");
    expect(verify(
      null,
      Buffer.from(gatewayLaunchSigningMessage(claims), "utf8"),
      keys.publicKey,
      Buffer.from(signature!, "base64url"),
    )).toBe(true);
  });

  it("rejects absolute, traversal and credential-bearing proxy paths", () => {
    const keys = generateKeyPairSync("ed25519");
    for (const path of [
      "https://evil.example/workers",
      "//evil.example/workers",
      "/../admin",
      "/workers/%2e%2e/admin",
      "/workers\\..\\admin",
      "/workers?ticket=htlt.secret",
      `/${"a".repeat(600)}`,
    ]) {
      expect(() => issueGatewayProxyGrant({
        userId: "user_1",
        companyId: "company_1",
        haGroupId: "a".repeat(32),
        nodeId: "b".repeat(32),
        purpose: "html",
        path,
        issuedAt: "2026-11-01T08:00:00.000Z",
        expiresAt: "2026-11-01T08:01:00.000Z",
      }, keys.privateKey)).toThrow(/path is invalid|path must be/u);
    }
  });

  it("keeps the one minute lifetime for proxy grants", () => {
    const keys = generateKeyPairSync("ed25519");
    expect(() => issueGatewayProxyGrant({
      userId: "user_1",
      companyId: "company_1",
      haGroupId: "a".repeat(32),
      nodeId: "b".repeat(32),
      purpose: "upload",
      path: "/upload",
      issuedAt: "2026-11-01T08:00:00.000Z",
      expiresAt: "2026-11-01T08:01:01.000Z",
    }, keys.privateKey)).toThrow(/60 seconds/u);
  });
});
