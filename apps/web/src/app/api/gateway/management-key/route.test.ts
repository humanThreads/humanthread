import { generateKeyPairSync, verify } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveGatewayLaunchSigningKey: vi.fn(),
}));

vi.mock("@/lib/local-gateway/launch-signing-key", () => ({
  resolveGatewayLaunchSigningKey: mocks.resolveGatewayLaunchSigningKey,
}));

describe("gateway management key discovery", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("publishes only the Ed25519 public key with bounded cache headers", async () => {
    const keys = generateKeyPairSync("ed25519");
    const exported = keys.publicKey.export({ format: "jwk" });
    const publicKeyJwk = {
      kty: "OKP" as const,
      crv: "Ed25519" as const,
      x: String(exported.x),
    };
    mocks.resolveGatewayLaunchSigningKey.mockReturnValue({
      keyId: "ed25519-fixture",
      signer: keys.privateKey,
      publicKeyJwk,
    });
    const { GET } = await import("./route");

    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("max-age=300");
    await expect(response.json()).resolves.toEqual({
      version: 1,
      algorithm: "Ed25519",
      keyId: "ed25519-fixture",
      publicKeyJwk: {
        kty: "OKP",
        crv: "Ed25519",
        x: publicKeyJwk.x,
      },
    });
  });

  it("returns a no-store unavailable response instead of exposing private material", async () => {
    mocks.resolveGatewayLaunchSigningKey.mockImplementation(() => {
      throw new Error("secret unavailable");
    });
    const { GET } = await import("./route");

    const response = await GET();
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(text).not.toMatch(/private|secret unavailable/iu);
  });
});
