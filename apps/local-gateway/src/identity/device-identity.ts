import { createHash, createPublicKey, generateKeyPairSync } from "node:crypto";

import type { GatewayDatabase, GatewayIdentity, GatewayMasterKey } from "../persistence/sqlite";

export interface EnsureDeviceIdentityInput {
  database: GatewayDatabase;
  masterKey: GatewayMasterKey;
  installationId: string;
}

export function ensureDeviceIdentity(input: EnsureDeviceIdentityInput): GatewayIdentity {
  const existing = input.database.getIdentity();
  if (existing) {
    input.masterKey.decrypt(existing.encryptedPrivateKey);
    return existing;
  }

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ format: "pem", type: "spki" }).toString();
  const privateKeyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const identity = {
    nodeId: deriveGatewayId("gateway-node", input.installationId),
    publicKey: publicKeyPem,
    encryptedPrivateKey: input.masterKey.encrypt(privateKeyPem),
  };
  input.database.setIdentity(identity);
  return identity;
}

function deriveGatewayId(kind: string, opaqueId: string): string {
  return createHash("md5")
    .update(`humanthread-gateway-id-v1\0${kind}\0${opaqueId}`, "utf8")
    .digest("hex");
}

export function publicKeyFingerprint(publicKey: string): string {
  const der = createPublicKey(publicKey).export({ format: "der", type: "spki" });
  return `sha256:${createHash("sha256").update(der).digest("hex")}`;
}
