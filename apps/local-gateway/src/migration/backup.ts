import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
} from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { CredentialEncryptionKey } from "../vault/crypto";

const BACKUP_VERSION = 1;

export interface EncryptedGatewayBackup {
  version: 1;
  algorithm: "aes-256-gcm";
  iv: string;
  tag: string;
  ciphertext: string;
  /** SHA-256 of the raw ciphertext bytes, so a restored copy is verified before decryption. */
  digest: string;
  createdAt: string;
}

export class MigrationBackupError extends Error {
  constructor(public readonly code: "migration_backup_failed", message: string) {
    super(message);
    this.name = "MigrationBackupError";
  }
}

function backupKey(key: CredentialEncryptionKey): Buffer {
  return createHmac("sha256", key.bytes)
    .update("humanthread-gateway-migration-backup-v1", "utf8")
    .digest();
}

export function encryptedBackupDigest(ciphertext: Buffer): string {
  return createHash("sha256").update(ciphertext).digest("hex");
}

/**
 * Copies the whole gateway SQLite file into one password-protected envelope.
 * The copy contains only already-encrypted Vault ciphertext, never a plaintext
 * credential value. Callers must checkpoint WAL before invoking this.
 */
export async function writeEncryptedBackup(input: {
  databasePath: string;
  destination: string;
  key: CredentialEncryptionKey;
  now?: Date;
}): Promise<{ path: string; digest: string }> {
  let plaintext: Buffer;
  try {
    plaintext = await readFile(input.databasePath);
  } catch {
    throw new MigrationBackupError("migration_backup_failed", "Gateway database could not be read for backup");
  }
  const iv = randomBytes(12);
  let ciphertext: Buffer;
  let tag: Buffer;
  try {
    const cipher = createCipheriv("aes-256-gcm", backupKey(input.key), iv);
    ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    tag = cipher.getAuthTag();
  } catch {
    throw new MigrationBackupError("migration_backup_failed", "Gateway database backup encryption failed");
  }
  const digest = encryptedBackupDigest(ciphertext);
  const envelope: EncryptedGatewayBackup = {
    version: BACKUP_VERSION,
    algorithm: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    digest,
    createdAt: (input.now ?? new Date()).toISOString(),
  };
  try {
    await mkdir(dirname(input.destination), { recursive: true, mode: 0o700 });
    await writeFile(input.destination, `${JSON.stringify(envelope)}\n`, { mode: 0o600 });
    await chmod(input.destination, 0o600);
  } catch {
    throw new MigrationBackupError("migration_backup_failed", "Gateway database backup could not be persisted");
  }
  return { path: input.destination, digest };
}

/**
 * Decrypts a verified backup into a caller-provided scratch path (mode 0600).
 * The scratch copy is a restore drill target, not a durable plaintext database.
 */
export async function restoreEncryptedBackup(input: {
  backupPath: string;
  destination: string;
  key: CredentialEncryptionKey;
}): Promise<{ digest: string }> {
  let envelope: EncryptedGatewayBackup;
  try {
    envelope = JSON.parse(await readFile(input.backupPath, "utf8")) as EncryptedGatewayBackup;
  } catch {
    throw new MigrationBackupError("migration_backup_failed", "Gateway database backup could not be read");
  }
  if (envelope.version !== BACKUP_VERSION || envelope.algorithm !== "aes-256-gcm"
    || typeof envelope.iv !== "string" || typeof envelope.tag !== "string"
    || typeof envelope.ciphertext !== "string" || typeof envelope.digest !== "string") {
    throw new MigrationBackupError("migration_backup_failed", "Gateway database backup envelope is invalid");
  }
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  if (encryptedBackupDigest(ciphertext) !== envelope.digest) {
    throw new MigrationBackupError("migration_backup_failed", "Gateway database backup digest does not match");
  }
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", backupKey(input.key), Buffer.from(envelope.iv, "base64"));
    decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new MigrationBackupError("migration_backup_failed", "Gateway database backup authentication failed");
  }
  try {
    await mkdir(dirname(input.destination), { recursive: true, mode: 0o700 });
    await writeFile(input.destination, plaintext, { mode: 0o600 });
    await chmod(input.destination, 0o600);
  } catch {
    throw new MigrationBackupError("migration_backup_failed", "Gateway database backup could not be restored");
  }
  return { digest: envelope.digest };
}
