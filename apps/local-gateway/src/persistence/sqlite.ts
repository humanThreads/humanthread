import { randomBytes, createCipheriv, createDecipheriv, scryptSync } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { gatewayMigrations } from "./migrations";

export interface GatewayIdentity {
  nodeId: string;
  publicKey: string;
  encryptedPrivateKey: string;
}

export interface GatewayDatabase {
  transaction<T>(operation: () => T): T;
  setIdentity(identity: GatewayIdentity): void;
  getIdentity(): GatewayIdentity | null;
  setMeta(key: string, value: string): void;
  getMeta(key: string): string | null;
  pragma(name: string): number | string;
  execute(sql: string, ...params: readonly (string | number | null)[]): void;
  queryOne(sql: string, ...params: readonly (string | number | null)[]): Record<string, unknown> | null;
  queryAll(sql: string, ...params: readonly (string | number | null)[]): readonly Record<string, unknown>[];
  migrationVersions(): number[];
  close(options?: { checkpoint?: boolean }): void;
}

interface DatabaseInput {
  path: string;
  mode: "single";
  dataDir?: string;
}

export async function openGatewayDatabase(input: DatabaseInput): Promise<GatewayDatabase> {
  if (input.mode !== "single") throw new Error("Local gateway currently supports single database mode only");
  const dataDir = input.dataDir ?? dirname(input.path);
  await ensureRealDirectory(dataDir);
  if (process.platform !== "win32") await chmod(dataDir, 0o700);

  const database = new DatabaseSync(input.path);
  try {
    if (process.platform !== "win32") await chmod(input.path, 0o600);
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("PRAGMA foreign_keys = ON");
    database.exec("PRAGMA busy_timeout = 5000");
    applyMigrations(database);
  } catch (error) {
    database.close();
    throw error;
  }

  return {
    transaction(operation) {
      database.exec("BEGIN IMMEDIATE");
      try {
        const value = operation();
        database.exec("COMMIT");
        return value;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
    setIdentity(identity) {
      validateIdentity(identity);
      const existing = selectIdentity(database);
      if (existing && existing.nodeId !== identity.nodeId) {
        throw new Error("Gateway database identity is already set");
      }
      const timestamp = new Date().toISOString();
      database.prepare(`
        INSERT INTO gateway_identity (node_id, public_key, encrypted_private_key, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(node_id) DO UPDATE SET
          public_key = excluded.public_key,
          encrypted_private_key = excluded.encrypted_private_key,
          updated_at = excluded.updated_at
      `).run(identity.nodeId, identity.publicKey, identity.encryptedPrivateKey, timestamp, timestamp);
    },
    getIdentity() {
      return selectIdentity(database);
    },
    setMeta(key, value) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,190}$/u.test(key) || value.length > 1_048_576) {
        throw new Error("Gateway metadata is invalid");
      }
      database.prepare(`
        INSERT INTO gateway_meta (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(key, value, new Date().toISOString());
    },
    getMeta(key) {
      const row = database.prepare("SELECT value FROM gateway_meta WHERE key = ?").get(key) as
        | Record<string, unknown>
        | undefined;
      return row ? String(row.value) : null;
    },
    pragma(name) {
      if (name !== "journal_mode" && name !== "foreign_keys" && name !== "busy_timeout"
        && name !== "user_version" && name !== "wal_checkpoint(TRUNCATE)") {
        throw new Error("Unsupported gateway pragma");
      }
      const row = database.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
      const value = row?.[Object.keys(row)[0] ?? ""];
      return typeof value === "number" || typeof value === "string" ? value : String(value ?? "");
    },
    execute(sql, ...params) {
      database.prepare(sql).run(...params);
    },
    queryOne(sql, ...params) {
      return (database.prepare(sql).get(...params) as Record<string, unknown> | undefined) ?? null;
    },
    queryAll(sql, ...params) {
      return database.prepare(sql).all(...params) as Record<string, unknown>[];
    },
    migrationVersions() {
      return database.prepare("SELECT version FROM gateway_schema_migrations ORDER BY version").all()
        .map((row: unknown) => Number((row as Record<string, unknown>).version));
    },
    close(options = {}) {
      if (options.checkpoint !== false) database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      database.close();
    },
  };
}

export interface GatewayMasterKey {
  readonly bytes: Uint8Array;
  encrypt(plaintext: string): string;
  decrypt(ciphertext: string): string;
}

export async function loadOrCreateMasterKey(dataDir: string): Promise<GatewayMasterKey> {
  await ensureRealDirectory(dataDir);
  if (process.platform !== "win32") await chmod(dataDir, 0o700);
  const keyPath = join(dataDir, "master.key");
  let key: Buffer;
  try {
    key = Buffer.from((await readFile(keyPath, "utf8")).trim(), "base64url");
    if (key.length !== 32) throw new Error("Local gateway master key is invalid");
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") throw error;
    key = randomBytes(32);
    const file = await open(keyPath, "wx", 0o600);
    try {
      await file.writeFile(key.toString("base64url"), "utf8");
    } finally {
      await file.close();
    }
    if (process.platform !== "win32") await chmod(keyPath, 0o600);
  }

  return {
    bytes: key,
    encrypt(plaintext) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ciphertext.toString("base64url")].join(".");
    },
    decrypt(value) {
      const [version, iv, tag, ciphertext] = value.split(".");
      if (version !== "v1" || !iv || !tag || ciphertext === undefined) throw new Error("Encrypted gateway value is invalid");
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
      decipher.setAuthTag(Buffer.from(tag, "base64url"));
      return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
    },
  };
}

async function ensureRealDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const directory = await lstat(path);
  if (!directory.isDirectory() || directory.isSymbolicLink()) {
    throw new Error("Local gateway data path must be a real directory");
  }
}

function applyMigrations(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS gateway_schema_migrations (
      version INTEGER NOT NULL PRIMARY KEY,
      applied_at TEXT NOT NULL
    ) STRICT;
  `);
  const applied = new Set(database.prepare("SELECT version FROM gateway_schema_migrations").all()
    .map((row: unknown) => Number((row as Record<string, unknown>).version)));
  for (const migration of gatewayMigrations) {
    if (applied.has(migration.version)) continue;
    database.exec("BEGIN IMMEDIATE");
    try {
      database.exec(migration.sql);
      database.prepare("INSERT INTO gateway_schema_migrations (version, applied_at) VALUES (?, ?)")
        .run(migration.version, new Date().toISOString());
      database.exec(`PRAGMA user_version = ${migration.version}`);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }
}

function selectIdentity(database: DatabaseSync): GatewayIdentity | null {
  const row = database.prepare(`
    SELECT node_id, public_key, encrypted_private_key
    FROM gateway_identity
    ORDER BY created_at
    LIMIT 1
  `).get() as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    nodeId: String(row.node_id),
    publicKey: String(row.public_key),
    encryptedPrivateKey: String(row.encrypted_private_key),
  };
}

function validateIdentity(identity: GatewayIdentity): void {
  if (!/^[a-f0-9]{32}$/u.test(identity.nodeId)) throw new Error("Gateway node ID must be a lowercase MD5");
  if (!identity.publicKey.trim() || identity.publicKey.length > 16_384) throw new Error("Gateway public key is invalid");
  if (!identity.encryptedPrivateKey.trim() || identity.encryptedPrivateKey.length > 1_048_576) {
    throw new Error("Gateway encrypted private key is invalid");
  }
}
