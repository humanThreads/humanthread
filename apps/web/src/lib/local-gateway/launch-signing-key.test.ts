import { createPublicKey, sign, verify } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  createGatewayLaunchSigningKey,
  resolveGatewayLaunchSigningKey,
} from "./launch-signing-key";

describe("gateway launch signing key", () => {
  it("derives a stable Ed25519 key without exposing its configuration secret", () => {
    const secret = `fixture-${"a".repeat(48)}`;
    const first = createGatewayLaunchSigningKey(secret);
    const second = createGatewayLaunchSigningKey(secret);

    expect(first.keyId).toBe(second.keyId);
    expect(first.publicKeyJwk).toEqual(second.publicKeyJwk);
    expect(JSON.stringify(first.publicKeyJwk)).not.toContain(secret);
    expect(first.publicKeyJwk).toMatchObject({ kty: "OKP", crv: "Ed25519" });
  });

  it("derives a different key for a different web session secret", () => {
    const first = createGatewayLaunchSigningKey(`fixture-${"a".repeat(48)}`);
    const second = createGatewayLaunchSigningKey(`fixture-${"b".repeat(48)}`);
    expect(first.publicKeyJwk.x).not.toBe(second.publicKeyJwk.x);
  });

  it("rejects a missing or weak web session secret", () => {
    expect(() => resolveGatewayLaunchSigningKey({})).toThrow(/unavailable/u);
    expect(() => createGatewayLaunchSigningKey("short")).toThrow(/unavailable/u);
  });

  it("exposes a public key that verifies signatures from its private key", () => {
    const key = createGatewayLaunchSigningKey(`fixture-${"c".repeat(48)}`);
    const publicKey = createPublicKey({ key: key.publicKeyJwk, format: "jwk" });
    const message = Buffer.from("launch");
    const signature = sign(null, message, key.signer);
    expect(verify(null, message, publicKey, signature)).toBe(true);
  });
});
