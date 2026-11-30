import { z } from "zod";

import type { GatewayDatabase } from "../persistence/sqlite";
import { deriveGatewayPersistenceId as deriveGatewayId } from "../persistence/gateway-id";
import {
  credentialScopeFingerprint,
  credentialValueFingerprint,
  decryptCredential,
  encryptCredential,
  type CredentialEncryptionKey,
  type CredentialEnvelope,
} from "./crypto";

const credentialInputSchema = z.object({
  companyId: z.string().trim().min(1).max(191),
  projectId: z.string().trim().min(1).max(191),
  name: z.string().trim().min(1).max(191).regex(/^[A-Z_][A-Z0-9_]{0,190}$/u),
  purpose: z.enum(["database", "git", "license", "mcp", "other"]),
  plaintext: z.string().min(1).max(1_048_576),
  expectedVersion: z.number().int().positive().nullable(),
  masterKey: z.custom<CredentialEncryptionKey>(isEncryptionKey),
  actorUserId: z.string().trim().min(1).max(191).optional(),
}).strict();

const readInputSchema = z.object({
  companyId: z.string().trim().min(1).max(191),
  projectId: z.string().trim().min(1).max(191),
  name: z.string().trim().min(1).max(191),
  masterKey: z.custom<CredentialEncryptionKey>(isEncryptionKey),
}).strict();

const revokeInputSchema = z.object({
  companyId: z.string().trim().min(1).max(191),
  projectId: z.string().trim().min(1).max(191),
  name: z.string().trim().min(1).max(191),
  version: z.number().int().positive(),
  actorUserId: z.string().trim().min(1).max(191).optional(),
}).strict();

const readMetadataInputSchema = z.object({
  companyId: z.string().trim().min(1).max(191),
  projectId: z.string().trim().min(1).max(191),
  name: z.string().trim().min(1).max(191),
}).strict();

const deleteInputSchema = z.object({
  companyId: z.string().trim().min(1).max(191),
  projectId: z.string().trim().min(1).max(191),
  name: z.string().trim().min(1).max(191),
  actorUserId: z.string().trim().min(1).max(191).optional(),
}).strict();

const listAuditInputSchema = z.object({
  companyId: z.string().trim().min(1).max(191),
  projectId: z.string().trim().min(1).max(191),
  name: z.string().trim().min(1).max(191).optional(),
  limit: z.number().int().min(1).max(200).optional(),
}).strict();

const usageSummaryInputSchema = z.object({
  companyId: z.string().trim().min(1).max(191),
  projectId: z.string().trim().min(1).max(191),
}).strict();

const listInputSchema = z.object({
  companyId: z.string().trim().min(1).max(191),
  projectId: z.string().trim().min(1).max(191),
}).strict();

export interface CredentialMetadata {
  name: string;
  purpose: z.infer<typeof credentialInputSchema>["purpose"];
  version: number;
  fingerprint: string;
  status: "configured" | "revoked";
  updatedAt: string;
}

export interface StoredCredential {
  name: string;
  version: number;
  value: string;
  purpose: z.infer<typeof credentialInputSchema>["purpose"];
}

export type CredentialAuditAction =
  | "created"
  | "rotated"
  | "revoked"
  | "deleted"
  | "granted"
  | "denied"
  | "brokered";

export interface CredentialAuditEntry {
  name: string;
  action: CredentialAuditAction;
  purpose: CredentialMetadata["purpose"];
  version: number | null;
  result: "succeeded" | "denied" | "failed";
  occurredAt: string;
  actorDigest: string | null;
  taskDigest: string | null;
}

export interface CredentialUsageSummary {
  name: string;
  lastUsedAt: string | null;
  activeTaskCount: number;
}

export interface VaultStore {
  put(input: z.input<typeof credentialInputSchema>): Promise<CredentialMetadata>;
  readLatest(input: z.input<typeof readInputSchema>): Promise<StoredCredential | null>;
  revoke(input: z.input<typeof revokeInputSchema>): Promise<void>;
  readMetadata(input: z.input<typeof readMetadataInputSchema>): Promise<CredentialMetadata | null>;
  delete(input: z.input<typeof deleteInputSchema>): Promise<void>;
  listMetadata(input: z.input<typeof listInputSchema>): Promise<CredentialMetadata[]>;
  listAudit(input: z.input<typeof listAuditInputSchema>): Promise<CredentialAuditEntry[]>;
  listUsageSummary(input: z.input<typeof usageSummaryInputSchema>): Promise<CredentialUsageSummary[]>;
}

export class VaultError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "VaultError";
  }
}

export function createSqliteVaultStore(database: GatewayDatabase): VaultStore {
  return {
    async put(rawInput) {
      const input = credentialInputSchema.parse(rawInput);
      const scopeDigest = credentialScopeFingerprint({
        companyId: input.companyId,
        projectId: input.projectId,
        name: input.name,
      });
      return database.transaction(() => {
        const latest = database.queryOne(`
          SELECT version, status FROM gateway_environment_credentials
          WHERE scope_digest = ? ORDER BY version DESC LIMIT 1
        `, scopeDigest);
        const currentVersion = latest ? Number(latest.version) : null;
        if (input.expectedVersion !== currentVersion) {
          throw new VaultError("credential_version_conflict", "Credential version does not match current metadata");
        }
        const version = (currentVersion ?? 0) + 1;
        const envelope = encryptCredential(input.plaintext, {
          companyId: input.companyId,
          projectId: input.projectId,
          name: input.name,
          version,
        }, input.masterKey);
        const now = new Date().toISOString();
        database.execute(`
          UPDATE gateway_environment_credentials SET status = 'superseded', updated_at = ?
          WHERE scope_digest = ? AND status = 'configured'
        `, now, scopeDigest);
        database.execute(`
          INSERT INTO gateway_environment_credentials (
            scope_digest, version, name, purpose, status, algorithm, key_version,
            nonce, tag, ciphertext, value_fingerprint, created_at, updated_at, revoked_at
          ) VALUES (?, ?, ?, ?, 'configured', ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        `,
        scopeDigest,
        version,
        input.name,
        input.purpose,
        envelope.algorithm,
        envelope.keyVersion,
        envelope.nonce,
        envelope.tag,
        envelope.ciphertext,
        credentialValueFingerprint(input.plaintext, {
          companyId: input.companyId,
          projectId: input.projectId,
          name: input.name,
          version,
        }, input.masterKey),
        now,
        now,
        );
        recordAudit(database, {
          scopeDigest,
          name: input.name,
          purpose: input.purpose,
          version,
          action: input.expectedVersion === null ? "created" : "rotated",
          result: "succeeded",
          actorDigest: input.actorUserId
            ? deriveGatewayId("management-user", input.actorUserId)
            : null,
          taskDigest: null,
          occurredAt: now,
        });
        return {
          name: input.name,
          purpose: input.purpose,
          version,
          fingerprint: credentialValueFingerprint(input.plaintext, {
            companyId: input.companyId,
            projectId: input.projectId,
            name: input.name,
            version,
          }, input.masterKey),
          status: "configured" as const,
          updatedAt: now,
        };
      });
    },
    async readLatest(rawInput) {
      const input = readInputSchema.parse(rawInput);
      const scopeDigest = credentialScopeFingerprint({
        companyId: input.companyId,
        projectId: input.projectId,
        name: input.name,
      });
      const row = database.queryOne(`
        SELECT version, name, purpose, algorithm, key_version, nonce, tag, ciphertext
        FROM gateway_environment_credentials
        WHERE scope_digest = ? AND name = ? AND status = 'configured'
        ORDER BY version DESC LIMIT 1
      `, scopeDigest, input.name);
      if (!row) return null;
      const envelope: CredentialEnvelope = {
        algorithm: String(row.algorithm) as CredentialEnvelope["algorithm"],
        keyVersion: Number(row.key_version),
        nonce: String(row.nonce),
        tag: String(row.tag),
        ciphertext: String(row.ciphertext),
      };
      try {
        return {
          name: String(row.name),
          version: Number(row.version),
          purpose: String(row.purpose) as StoredCredential["purpose"],
          value: decryptCredential(envelope, {
            companyId: input.companyId,
            projectId: input.projectId,
            name: input.name,
            version: Number(row.version),
          }, input.masterKey),
        };
      } catch {
        throw new VaultError("credential_decryption_failed", "Credential cannot be decrypted");
      }
    },
    async revoke(rawInput) {
      const input = revokeInputSchema.parse(rawInput);
      const scopeDigest = credentialScopeFingerprint({
        companyId: input.companyId,
        projectId: input.projectId,
        name: input.name,
      });
      const now = new Date().toISOString();
      database.transaction(() => {
        const row = database.queryOne(`
          SELECT purpose FROM gateway_environment_credentials
          WHERE scope_digest = ? AND name = ? AND version = ? AND status = 'configured'
        `, scopeDigest, input.name, input.version);
        if (!row) throw new VaultError("credential_not_found", "Credential version is not configured");
        database.execute(`
          UPDATE gateway_environment_credentials
          SET status = 'revoked', updated_at = ?, revoked_at = ?
          WHERE scope_digest = ? AND version = ?
        `, now, now, scopeDigest, input.version);
        recordAudit(database, {
          scopeDigest,
          name: input.name,
          purpose: String(row.purpose),
          version: input.version,
          action: "revoked",
          result: "succeeded",
          actorDigest: input.actorUserId
            ? deriveGatewayId("management-user", input.actorUserId)
            : null,
          taskDigest: null,
          occurredAt: now,
        });
      });
    },
    async readMetadata(rawInput) {
      const input = readMetadataInputSchema.parse(rawInput);
      const scopeDigest = credentialScopeFingerprint({
        companyId: input.companyId,
        projectId: input.projectId,
        name: input.name,
      });
      const row = database.queryOne(`
        SELECT name, purpose, version, value_fingerprint, status, updated_at
        FROM gateway_environment_credentials
        WHERE scope_digest = ?
        ORDER BY version DESC LIMIT 1
      `, scopeDigest);
      return row ? toMetadata(row) : null;
    },
    async delete(rawInput) {
      const input = deleteInputSchema.parse(rawInput);
      const scopeDigest = credentialScopeFingerprint({
        companyId: input.companyId,
        projectId: input.projectId,
        name: input.name,
      });
      const now = new Date().toISOString();
      database.transaction(() => {
        const latest = database.queryOne(`
          SELECT version, purpose FROM gateway_environment_credentials
          WHERE scope_digest = ? ORDER BY version DESC LIMIT 1
        `, scopeDigest);
        if (!latest) throw new VaultError("credential_not_found", "Credential is not configured");
        database.execute(
          "DELETE FROM gateway_environment_credentials WHERE scope_digest = ?",
          scopeDigest,
        );
        recordAudit(database, {
          scopeDigest,
          name: input.name,
          purpose: String(latest.purpose),
          version: Number(latest.version),
          action: "deleted",
          result: "succeeded",
          actorDigest: input.actorUserId
            ? deriveGatewayId("management-user", input.actorUserId)
            : null,
          taskDigest: null,
          occurredAt: now,
        });
      });
    },
    async listAudit(rawInput) {
      const input = listAuditInputSchema.parse(rawInput);
      const names = input.name ? [input.name] : (await this.listMetadata({
        companyId: input.companyId,
        projectId: input.projectId,
      })).map((credential) => credential.name);
      if (names.length === 0) return [];
      const digests = names.map((name) => credentialScopeFingerprint({
        companyId: input.companyId,
        projectId: input.projectId,
        name,
      }));
      const rows = database.queryAll(`
        SELECT name, action, purpose, version, result, occurred_at, actor_digest, task_digest
        FROM gateway_credential_audit
        WHERE scope_digest IN (${digests.map(() => "?").join(", ")})
        ORDER BY occurred_at DESC, rowid DESC
        LIMIT ?
      `, ...digests, input.limit ?? 50);
      return rows.map((row) => ({
        name: String(row.name),
        action: String(row.action) as CredentialAuditEntry["action"],
        purpose: String(row.purpose) as CredentialMetadata["purpose"],
        version: row.version === null || row.version === undefined ? null : Number(row.version),
        result: String(row.result) as CredentialAuditEntry["result"],
        occurredAt: String(row.occurred_at),
        actorDigest: nullableDigest(row.actor_digest),
        taskDigest: nullableDigest(row.task_digest),
      }));
    },
    async listUsageSummary(rawInput) {
      const input = usageSummaryInputSchema.parse(rawInput);
      const metadata = await this.listMetadata({
        companyId: input.companyId,
        projectId: input.projectId,
      });
      const projectDigest = deriveGatewayId("project", input.projectId);
      return metadata.map((credential) => {
        const scopeDigest = credentialScopeFingerprint({
          companyId: input.companyId,
          projectId: input.projectId,
          name: credential.name,
        });
        const lastUsed = database.queryOne(`
          SELECT MAX(occurred_at) AS last_used_at
          FROM gateway_credential_audit
          WHERE scope_digest = ? AND action IN ('granted', 'brokered')
        `, scopeDigest)?.last_used_at;
        const active = database.queryOne(`
          SELECT COUNT(DISTINCT task_id) AS active_tasks
          FROM gateway_task_credential_assignments
          WHERE project_id = ? AND revoked_at IS NULL
            AND EXISTS (
              SELECT 1 FROM json_each(credential_requirements_json) AS requirement
              WHERE json_extract(requirement.value, '$.name') = ?
            )
        `, projectDigest, credential.name)?.active_tasks;
        return {
          name: credential.name,
          lastUsedAt: typeof lastUsed === "string" && lastUsed.length > 0 ? lastUsed : null,
          activeTaskCount: Number(active ?? 0),
        };
      });
    },
    async listMetadata(rawInput) {
      const input = listInputSchema.parse(rawInput);
      const namePrefixDigest = (name: string) => credentialScopeFingerprint({
        companyId: input.companyId,
        projectId: input.projectId,
        name,
      }).slice(0, 32);
      const names = database.queryAll(`
        SELECT name FROM gateway_environment_credentials GROUP BY name ORDER BY name ASC
      `).map((row) => String(row.name)).filter((name) => (
        database.queryOne(`
          SELECT 1 AS present FROM gateway_environment_credentials
          WHERE scope_digest LIKE ? LIMIT 1
        `, `${namePrefixDigest(name)}%`)
      ));
      if (names.length === 0) return [];
      const rows = database.queryAll(`
        SELECT name, purpose, version, value_fingerprint, status, updated_at
        FROM gateway_environment_credentials
        WHERE name IN (${names.map(() => "?").join(", ")})
        ORDER BY name ASC, version DESC
      `, ...names);
      return rows.filter((row) => database.queryOne(`
        SELECT 1 AS present FROM gateway_environment_credentials WHERE scope_digest = ?
      `, credentialScopeFingerprint({
        companyId: input.companyId,
        projectId: input.projectId,
        name: String(row.name),
      }))).filter((row, index, candidates) => (
        candidates.findIndex((candidate) => String(candidate.name) === String(row.name)) === index
      )).map((row) => ({
        name: String(row.name),
        purpose: String(row.purpose) as CredentialMetadata["purpose"],
        version: Number(row.version),
        fingerprint: String(row.value_fingerprint),
        status: String(row.status) === "configured" ? "configured" as const : "revoked" as const,
        updatedAt: String(row.updated_at),
      }));
    },
  };
}

function recordAudit(
  database: GatewayDatabase,
  entry: {
    scopeDigest: string;
    name: string;
    purpose: string;
    version: number;
    action: CredentialAuditAction;
    result: CredentialAuditEntry["result"];
    actorDigest: string | null;
    taskDigest: string | null;
    occurredAt: string;
  },
): void {
  database.execute(`
    INSERT INTO gateway_credential_audit (
      id, scope_digest, name, purpose, version, action, result,
      actor_digest, task_digest, occurred_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, deriveGatewayId("credential-audit", [
    entry.scopeDigest,
    entry.version,
    entry.action,
    entry.occurredAt,
    entry.actorDigest ?? "",
  ].join("\0")),
  entry.scopeDigest,
  entry.name,
  entry.purpose,
  entry.version,
  entry.action,
  entry.result,
  entry.actorDigest,
  entry.taskDigest,
  entry.occurredAt);
}

function toMetadata(row: Record<string, unknown>): CredentialMetadata {
  return {
    name: String(row.name),
    purpose: String(row.purpose) as CredentialMetadata["purpose"],
    version: Number(row.version),
    fingerprint: String(row.value_fingerprint),
    status: String(row.status) === "configured" ? "configured" : "revoked",
    updatedAt: String(row.updated_at),
  };
}

function nullableDigest(value: unknown): string | null {
  return typeof value === "string" && /^[a-f0-9]{32}$/u.test(value) ? value : null;
}

function isEncryptionKey(value: unknown): value is CredentialEncryptionKey {
  return Boolean(value && typeof value === "object" && "bytes" in value
    && Buffer.isBuffer(value.bytes) && value.bytes.byteLength === 32
    && "version" in value && Number.isInteger(value.version) && Number(value.version) > 0);
}
