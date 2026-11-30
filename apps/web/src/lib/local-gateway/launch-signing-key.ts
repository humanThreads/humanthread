import {
  createHmac,
  createPrivateKey,
  createPublicKey,
  type KeyObject,
} from "node:crypto";

const DERIVATION_DOMAIN = "humanthread-gateway-launch-signing-v1";
const ED25519_PKCS8_SEED_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export interface GatewayLaunchSigningKey {
  keyId: string;
  signer: KeyObject;
  publicKeyJwk: {
    kty: "OKP";
    crv: "Ed25519";
    x: string;
  };
}

export function createGatewayLaunchSigningKey(
  secret: string,
  source: Record<string, string | undefined> = process.env,
): GatewayLaunchSigningKey {
  const configured = secret.trim();
  if (configured.length < 32) throw new Error("Gateway launch signing secret is unavailable");
  const seed = createHmac("sha256", configured)
    .update(DERIVATION_DOMAIN)
    .digest();
  let signingKey: KeyObject;
  let publicKey: KeyObject;
  try {
    signingKey = createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_SEED_PREFIX, seed]),
      format: "der",
      type: "pkcs8",
    });
    publicKey = createPublicKey(signingKey);
  } catch {
    throw new Error("Gateway launch signing key is unavailable");
  }
  const jwk = publicKey.export({ format: "jwk" });
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || !jwk.x) {
    throw new Error("Gateway launch signing key is invalid");
  }
  return {
    keyId: `ed25519-${createHmac("sha256", seed)
      .update("key-id")
      .digest("base64url")
      .slice(0, 16)}`,
    signer: signingKey,
    publicKeyJwk: { kty: "OKP", crv: "Ed25519", x: jwk.x },
  };
}

export function resolveGatewayLaunchSigningKey(
  source: Record<string, string | undefined> = process.env,
): GatewayLaunchSigningKey {
  const secret = source.HUMANTHREAD_WEB_SESSION_SECRET?.trim();
  if (!secret) throw new Error("Gateway launch signing secret is unavailable");
  return createGatewayLaunchSigningKey(secret, source);
}
