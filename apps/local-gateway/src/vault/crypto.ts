import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
} from "node:crypto";

import { z } from "zod";

const credentialScopeSchema = z.object({
  companyId: z.string().trim().min(1).max(191),
  projectId: z.string().trim().min(1).max(191),
  name: z.string().trim().min(1).max(191),
  version: z.number().int().positive(),
}).strict();

const credentialEnvelopeSchema = z.object({
  algorithm: z.literal("aes-256-gcm"),
  keyVersion: z.number().int().positive(),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16}$/u),
  tag: z.string().regex(/^[A-Za-z0-9_-]{22}$/u),
  ciphertext: z.string().regex(/^[A-Za-z0-9_-]+$/u),
}).strict();

export interface CredentialEncryptionKey {
  readonly version: number;
  readonly bytes: Buffer;
}

export type CredentialScope = z.infer<typeof credentialScopeSchema>;
export type CredentialEnvelope = z.infer<typeof credentialEnvelopeSchema>;

export function createCredentialEncryptionKey(
  material: string | Buffer,
  version = 1,
): CredentialEncryptionKey {
  if (!Number.isInteger(version) || version < 1) {
    throw new Error("Credential encryption key version must be positive");
  }
  if (typeof material === "string" && Buffer.byteLength(material, "utf8") < 32) {
    throw new Error("Credential encryption key material must be at least 32 bytes");
  }
  if (Buffer.isBuffer(material) && material.byteLength !== 32) {
    throw new Error("Credential encryption key must be exactly 32 bytes");
  }
  return {
    version,
    bytes: Buffer.isBuffer(material)
      ? Buffer.from(material)
      : createHash("sha256").update(material, "utf8").digest(),
  };
}

export function encryptCredential(
  plaintext: string,
  rawScope: CredentialScope,
  key: CredentialEncryptionKey,
): CredentialEnvelope {
  validatePlaintext(plaintext);
  const scope = credentialScopeSchema.parse(rawScope);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key.bytes, nonce);
  cipher.setAAD(aad(scope));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    algorithm: "aes-256-gcm",
    keyVersion: key.version,
    nonce: nonce.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
    ciphertext: ciphertext.toString("base64url"),
  };
}

export function decryptCredential(
  rawEnvelope: CredentialEnvelope,
  rawScope: CredentialScope,
  key: CredentialEncryptionKey,
): string {
  const parsed = credentialEnvelopeSchema.safeParse(rawEnvelope);
  if (!parsed.success || parsed.data.keyVersion !== key.version) {
    throw new Error("Credential envelope is invalid or uses an unavailable key version");
  }
  const envelope = parsed.data;
  const scope = credentialScopeSchema.parse(rawScope);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key.bytes, Buffer.from(envelope.nonce, "base64url"));
    decipher.setAAD(aad(scope));
    decipher.setAuthTag(Buffer.from(envelope.tag, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new Error("Credential envelope authentication failed");
  }
}

export function credentialScopeFingerprint(input: {
  companyId: string;
  projectId: string;
  name: string;
}): string {
  const parsed = credentialScopeSchema.omit({ version: true }).parse(input);
  return createHash("sha256")
    .update("humanthread-environment-credential-scope-v1\0", "utf8")
    .update(parsed.companyId, "utf8")
    .update("\0", "utf8")
    .update(parsed.projectId, "utf8")
    .update("\0", "utf8")
    .update(parsed.name, "utf8")
    .digest("hex");
}

/**
 * Keyed scope fingerprint for platform projections and management read models.
 * It binds company + project + credential name under the gateway master key so
 * an operator-visible identifier cannot be recomputed without the key, and it
 * never derives from the credential value or ciphertext.
 */
export function credentialScopeHmacFingerprint(
  input: { companyId: string; projectId: string; name: string },
  key: CredentialEncryptionKey,
): string {
  const parsed = credentialScopeSchema.omit({ version: true }).parse(input);
  return createHmac("sha256", key.bytes)
    .update("humanthread-environment-credential-scope-hmac-v1\0", "utf8")
    .update(parsed.companyId, "utf8")
    .update("\0", "utf8")
    .update(parsed.projectId, "utf8")
    .update("\0", "utf8")
    .update(parsed.name, "utf8")
    .digest("hex")
    .slice(0, 32);
}

export function credentialValueFingerprint(
  value: string,
  rawScope: CredentialScope,
  key: CredentialEncryptionKey,
): string {
  validatePlaintext(value);
  const scope = credentialScopeSchema.parse(rawScope);
  const fingerprintKey = createHmac("sha256", key.bytes)
    .update("humanthread-environment-credential-fingerprint-key-v1\0", "utf8")
    .update(scope.companyId, "utf8")
    .update("\0", "utf8")
    .update(scope.projectId, "utf8")
    .update("\0", "utf8")
    .update(scope.name, "utf8")
    .digest();
  return `hmacv1:${createHmac("sha256", fingerprintKey).update(value, "utf8").digest("hex")}`;
}

function aad(scope: CredentialScope): Buffer {
  return Buffer.from(JSON.stringify([
    "humanthread-environment-credential-v1",
    scope.companyId,
    scope.projectId,
    scope.name,
    scope.version,
  ]), "utf8");
}

function validatePlaintext(value: string): void {
  if (!value || Buffer.byteLength(value, "utf8") > 1_048_576 || /[\u0000]/u.test(value)) {
    throw new Error("Credential value is invalid");
  }
}
