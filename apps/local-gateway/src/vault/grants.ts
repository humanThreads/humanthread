import { createHash, randomBytes, randomUUID } from "node:crypto";

import { z } from "zod";

import type { StoredCredential, VaultStore } from "./store";
import {
  credentialScopeFingerprint,
  type CredentialEncryptionKey,
} from "./crypto";
import type { GatewayDatabase } from "../persistence/sqlite";
import { deriveGatewayPersistenceId as deriveGatewayId } from "../persistence/gateway-id";

const credentialDescriptorSchema = z.object({
  name: z.string().trim().min(1).max(191),
  purpose: z.enum(["database", "git", "license", "mcp", "other"]),
  version: z.number().int().positive(),
}).strict();

const requestSchema = z.object({
  workerSessionId: z.string().trim().min(1).max(191),
  attemptId: z.string().trim().min(1).max(191),
  taskId: z.string().trim().min(1).max(191),
  projectId: z.string().trim().min(1).max(191),
  slotId: z.string().regex(/^[a-f0-9]{32}$/u),
  credentials: z.array(credentialDescriptorSchema).min(1).max(128),
}).strict();

export type CredentialDescriptor = z.infer<typeof credentialDescriptorSchema>;

export interface TaskCredentialAssignment {
  workerSessionId: string;
  attemptId: string;
  taskId: string;
  projectId: string;
  slotId: string;
  pluginPackageId?: string | null;
  pluginVersion?: string | null;
  pluginDigest?: string | null;
  pluginNodeType?: string | null;
  pluginCredentialScopes: readonly {
    name: string;
    purpose: "database" | "git" | "license" | "mcp" | "other";
  }[];
  credentialRequirements: readonly CredentialDescriptor[];
}

export interface KnownTaskCredentialIdentity {
  attemptId: string;
  taskId: string;
  projectId: string;
}

export interface WorkerSessionClaims {
  workerSessionId: string;
  attemptId: string;
  taskId: string;
  projectId: string;
  slotId: string;
}

export interface WorkerSessionIssueOptions {
  ttlMs?: number;
}

export interface WorkerSessionRow extends WorkerSessionClaims {
  workerSessionDigest: string;
  attemptDigest: string;
  taskDigest: string;
  projectDigest: string;
  expiresAt: string;
}

interface IssuedWorkerSession {
  claims: WorkerSessionClaims;
  expiresAt: string;
}

export interface CredentialAssignmentLookup {
  findAssignmentByDigest(workerSessionDigest: string): Promise<TaskCredentialAssignment | null>;
}

const assignmentSchema = z.object({
  workerSessionId: z.string().trim().min(1).max(191),
  attemptId: z.string().trim().min(1).max(191),
  taskId: z.string().trim().min(1).max(191),
  projectId: z.string().trim().min(1).max(191),
  slotId: z.string().regex(/^[a-f0-9]{32}$/u),
  pluginPackageId: z.string().trim().min(3).max(191).nullable().optional(),
  pluginVersion: z.string().trim().min(1).max(128).nullable().optional(),
  pluginDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u).nullable().optional(),
  pluginNodeType: z.string().trim().min(3).max(191).nullable().optional(),
  pluginCredentialScopes: z.array(z.object({
    name: z.string().trim().min(1).max(191),
    purpose: z.enum(["database", "git", "license", "mcp", "other"]),
  }).strict()).max(32).optional(),
  credentialRequirements: z.array(credentialDescriptorSchema).max(128),
}).strict().superRefine((assignment, context) => {
  const scopes = assignment.pluginCredentialScopes ?? [];
  const scopeNames = new Set(scopes.map((scope) => scope.name));
  if (scopeNames.size !== scopes.length) {
    context.addIssue({
      code: "custom",
      path: ["pluginCredentialScopes"],
      message: "Plugin credential scopes must be unique",
    });
  }
});

export interface CredentialGrantStore {
  findAssignment(workerSessionId: string): Promise<TaskCredentialAssignment | null>;
  findAssignmentByDigest?(workerSessionDigest: string): Promise<TaskCredentialAssignment | null>;
  readGrantedCredential(input: {
    taskId: string;
    projectId: string;
    name: string;
    purpose: CredentialDescriptor["purpose"];
    version: number;
  }): Promise<{ value: string; version: number; purpose: CredentialDescriptor["purpose"] } | null>;
  recordBrokerage?(input: {
    workerSessionId: string;
    taskId: string;
    projectId: string;
    name: string;
    purpose: "database" | "git" | "license" | "mcp" | "other";
    version: number;
  }): Promise<void>;
  recordAudit?(input: {
    workerSessionId: string;
    taskId: string;
    projectId: string;
    name: string;
    purpose: "database" | "git" | "license" | "mcp" | "other";
    version: number;
    action: "granted" | "denied";
  }): Promise<void>;
}

export interface CredentialGrant {
  name: string;
  value: string;
  version: number;
}

export class CredentialGrantError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "CredentialGrantError";
  }
}

export function createCredentialGrantService(store: CredentialGrantStore) {
  return {
    async readAssignment(workerSessionId: string): Promise<TaskCredentialAssignment | null> {
      return store.findAssignment(workerSessionId);
    },
    async readAssignmentByDigest(workerSessionDigest: string): Promise<TaskCredentialAssignment | null> {
      return store.findAssignmentByDigest?.(workerSessionDigest) ?? null;
    },
    async recordBrokerage(input: {
      workerSessionId: string;
      taskId: string;
      projectId: string;
      name: string;
      purpose: "database" | "git" | "license" | "mcp" | "other";
      version: number;
    }): Promise<void> {
      if (!store.recordBrokerage) {
        throw new CredentialGrantError("credential_audit_failed", "Credential audit is unavailable");
      }
      await store.recordBrokerage(input);
    },
    async findAssignment(workerSessionId: string): Promise<TaskCredentialAssignment | null> {
      return store.findAssignment(workerSessionId);
    },
    async request(rawInput: z.input<typeof requestSchema>, options: { proxyOnly?: boolean } = {}): Promise<CredentialGrant[]> {
      const input = requestSchema.parse(rawInput);
      const assignment = await store.findAssignment(input.workerSessionId);
      if (
        !assignment
        || assignment.attemptId !== input.attemptId
        || assignment.taskId !== input.taskId
        || assignment.projectId !== input.projectId
        || assignment.slotId !== input.slotId
      ) {
        await recordDenial(store, auditInput(assignment, input.credentials[0]!, "denied"));
        throw new CredentialGrantError("credential_not_granted", "Credential is not granted to this worker session");
      }
      const uniqueCredentials = [...new Map(input.credentials.map((credential) => [
        [credential.name, credential.purpose, credential.version].join("\0"),
        credential,
      ])).values()];
      const allowed = new Set(assignment.credentialRequirements.map(descriptorKey));
      if (uniqueCredentials.some((credential) => !allowed.has(descriptorKey(credential)))) {
        await recordDenial(store, auditInput(
          assignment,
          uniqueCredentials.find((credential) => !allowed.has(descriptorKey(credential)))!,
          "denied",
        ));
        throw new CredentialGrantError("credential_not_granted", "Credential is not granted to this task");
      }
      const grants: CredentialGrant[] = [];
      for (const descriptor of uniqueCredentials) {
        const credential = await store.readGrantedCredential({
          taskId: input.taskId,
          projectId: input.projectId,
          ...descriptor,
        });
        if (!credential
          || credential.version !== descriptor.version
          || credential.purpose !== descriptor.purpose) {
          await recordDenial(store, auditInput(assignment, descriptor, "denied"));
          throw new CredentialGrantError("credential_unavailable", "Credential is missing or revoked");
        }
        try {
          await store.recordAudit?.(auditInput(assignment, descriptor, "granted"));
        } catch {
          throw new CredentialGrantError("credential_audit_failed", "Credential audit is unavailable");
        }
        grants.push({
          name: descriptor.name,
          value: options.proxyOnly ? "[gateway-proxied]" : credential.value,
          version: credential.version,
        });
      }
      return grants;
    },
  };
}

export function createVaultCredentialGrantStore(input: {
  assignments: () => Promise<readonly TaskCredentialAssignment[]>;
  vault: VaultStore;
  companyId: string;
  masterKey: CredentialEncryptionKey;
}): CredentialGrantStore {
  return {
    async findAssignment(workerSessionId) {
      const assignment = (await input.assignments())
        .find((candidate) => candidate.workerSessionId === workerSessionId);
      return assignment ? {
        ...assignment,
        credentialRequirements: assignment.credentialRequirements.map((credential) => ({ ...credential })),
      } : null;
    },
    async readGrantedCredential(credential) {
      const stored: StoredCredential | null = await input.vault.readLatest({
        companyId: input.companyId,
        projectId: credential.projectId,
        name: credential.name,
        masterKey: input.masterKey,
      });
      return stored ? { value: stored.value, version: stored.version, purpose: stored.purpose } : null;
    },
  };
}

export async function saveTaskCredentialAssignment(
  database: GatewayDatabase,
  rawAssignment: TaskCredentialAssignment,
): Promise<TaskCredentialAssignment> {
  const parsed = assignmentSchema.parse(rawAssignment);
  const assignment: TaskCredentialAssignment = {
    workerSessionId: parsed.workerSessionId,
    attemptId: parsed.attemptId,
    taskId: parsed.taskId,
    projectId: parsed.projectId,
    slotId: parsed.slotId,
    ...(parsed.pluginPackageId === undefined ? {} : { pluginPackageId: parsed.pluginPackageId }),
    ...(parsed.pluginVersion === undefined ? {} : { pluginVersion: parsed.pluginVersion }),
    ...(parsed.pluginDigest === undefined ? {} : { pluginDigest: parsed.pluginDigest }),
    ...(parsed.pluginNodeType === undefined ? {} : { pluginNodeType: parsed.pluginNodeType }),
    pluginCredentialScopes: parsed.pluginCredentialScopes ?? [],
    credentialRequirements: parsed.credentialRequirements,
  };
  database.transaction(() => {
    const existing = database.queryOne(`
      SELECT task_id, attempt_id, project_id, slot_id,
        plugin_package_id, plugin_version, plugin_digest, plugin_node_type,
        plugin_credential_scopes, credential_requirements_json
      FROM gateway_task_credential_assignments
      WHERE worker_session_id = ? AND revoked_at IS NULL
    `, deriveGatewayId("worker-session", assignment.workerSessionId));
    const existingIdentity = database.queryOne(`
      SELECT worker_session_id FROM gateway_credential_assignment_identities
      WHERE worker_session_id = ?
    `, deriveGatewayId("worker-session", assignment.workerSessionId));
    if (existing && (
      String(existing.task_id) !== deriveGatewayId("task", assignment.taskId)
      || String(existing.attempt_id) !== deriveGatewayId("task-attempt", assignment.attemptId)
      || String(existing.project_id) !== deriveGatewayId("project", assignment.projectId)
      || String(existing.slot_id) !== assignment.slotId
      || !samePluginBinding(existing, assignment)
    )) {
      throw new CredentialGrantError("credential_assignment_conflict", "Worker session is already bound to another attempt");
    }
    database.execute(`
      INSERT INTO gateway_task_credential_assignments (
        worker_session_id, attempt_id, task_id, project_id, slot_id,
        credential_names, credential_requirements_json, plugin_package_id, plugin_version, plugin_digest,
        plugin_node_type, plugin_credential_scopes, created_at, revoked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(worker_session_id) DO UPDATE SET
        attempt_id = excluded.attempt_id,
        task_id = excluded.task_id,
        project_id = excluded.project_id,
        slot_id = excluded.slot_id,
        credential_names = excluded.credential_names,
        credential_requirements_json = excluded.credential_requirements_json,
        plugin_package_id = excluded.plugin_package_id,
        plugin_version = excluded.plugin_version,
        plugin_digest = excluded.plugin_digest,
        plugin_node_type = excluded.plugin_node_type,
        plugin_credential_scopes = excluded.plugin_credential_scopes,
        created_at = excluded.created_at,
        revoked_at = NULL
    `,
    deriveGatewayId("worker-session", assignment.workerSessionId),
    deriveGatewayId("task-attempt", assignment.attemptId),
    deriveGatewayId("task", assignment.taskId),
    deriveGatewayId("project", assignment.projectId),
    assignment.slotId,
    JSON.stringify(assignment.credentialRequirements.map(({ name }) => name)),
    JSON.stringify(assignment.credentialRequirements),
    assignment.pluginPackageId ?? null,
    assignment.pluginVersion ?? null,
    assignment.pluginDigest ?? null,
    assignment.pluginNodeType ?? null,
    JSON.stringify(assignment.pluginCredentialScopes ?? []),
    new Date().toISOString(),
    );
    if (!existingIdentity) {
      database.execute(`
        INSERT INTO gateway_credential_assignment_identities (
          worker_session_id, worker_session_ref, attempt_id, attempt_ref,
          task_id, task_ref, project_id, project_ref
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `,
      deriveGatewayId("worker-session", assignment.workerSessionId),
      assignment.workerSessionId,
      deriveGatewayId("task-attempt", assignment.attemptId),
      assignment.attemptId,
      deriveGatewayId("task", assignment.taskId),
      assignment.taskId,
      deriveGatewayId("project", assignment.projectId),
      assignment.projectId,
      );
    }
  });
  return {
    ...assignment,
    pluginCredentialScopes: assignment.pluginCredentialScopes.map((scope) => ({ ...scope })),
    credentialRequirements: assignment.credentialRequirements.map((credential) => ({ ...credential })),
  };
}

export function revokeTaskCredentialAssignment(
  database: GatewayDatabase,
  input: { taskId: string; now?: Date },
): void {
  const now = (input.now ?? new Date()).toISOString();
  const taskDigest = deriveGatewayId("task", input.taskId);
  database.execute(`
    UPDATE gateway_task_credential_assignments
    SET revoked_at = COALESCE(revoked_at, ?)
    WHERE task_id = ?
  `, now, taskDigest);
  database.execute(`
    UPDATE gateway_worker_sessions
    SET revoked_at = COALESCE(revoked_at, ?)
    WHERE task_id = ? AND revoked_at IS NULL
  `, now, taskDigest);
}

export function createSqliteCredentialGrantStore(input: {
  database: GatewayDatabase;
  vault: VaultStore;
  companyId: string;
  masterKey: CredentialEncryptionKey;
}): CredentialGrantStore {
  return {
    async findAssignment(workerSessionId) {
      const workerSessionDigest = deriveGatewayId("worker-session", workerSessionId);
      return readAssignmentByDigest(input.database, workerSessionDigest, workerSessionId);
    },
    async findAssignmentByDigest(workerSessionDigest) {
      if (!/^[a-f0-9]{32}$/u.test(workerSessionDigest)) return null;
      return readAssignmentByDigest(input.database, workerSessionDigest, null);
    },
    async readGrantedCredential(credential) {
      const assignment = input.database.queryOne(`
        SELECT 1 AS granted FROM gateway_task_credential_assignments
        WHERE task_id = ? AND project_id = ? AND revoked_at IS NULL
          AND EXISTS (
            SELECT 1 FROM json_each(credential_requirements_json) AS requirement
            WHERE json_extract(requirement.value, '$.name') = ?
              AND json_extract(requirement.value, '$.purpose') = ?
              AND json_extract(requirement.value, '$.version') = ?
          )
        LIMIT 1
      `,
      deriveGatewayId("task", credential.taskId),
      deriveGatewayId("project", credential.projectId),
      credential.name,
      credential.purpose,
      credential.version,
      );
      if (!assignment) return null;
      const scopeDigest = credentialScopeFingerprint({
        companyId: input.companyId,
        projectId: credential.projectId,
        name: credential.name,
      });
      const stored = await input.vault.readLatest({
        companyId: input.companyId,
        projectId: credential.projectId,
        name: credential.name,
        masterKey: input.masterKey,
      });
      return stored ? { value: stored.value, version: stored.version, purpose: stored.purpose } : null;
    },
    async recordAudit(entry) {
      const scopeDigest = credentialScopeFingerprint({
        companyId: input.companyId,
        projectId: entry.projectId,
        name: entry.name,
      });
      const stored = input.database.queryOne(`
        SELECT version FROM gateway_environment_credentials
        WHERE scope_digest = ? AND name = ? AND status = 'configured'
        ORDER BY version DESC LIMIT 1
      `, scopeDigest, entry.name);
      const now = new Date().toISOString();
      input.database.execute(`
        INSERT INTO gateway_credential_audit (
          id, scope_digest, name, purpose, version, action, result,
          actor_digest, task_digest, occurred_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, deriveGatewayId("credential-audit", [
        entry.workerSessionId,
        entry.taskId,
        entry.name,
        entry.action,
        now,
        randomUUID(),
      ].join("\0")),
      scopeDigest,
      entry.name,
      entry.purpose,
      stored ? Number(stored.version) : null,
      entry.action,
      entry.action === "denied" ? "denied" : "succeeded",
      deriveGatewayId("worker-session", entry.workerSessionId),
      deriveGatewayId("task", entry.taskId),
      now);
    },
    async recordBrokerage(entry) {
      const now = new Date().toISOString();
      const scopeDigest = credentialScopeFingerprint({
        companyId: input.companyId,
        projectId: entry.projectId,
        name: entry.name,
      });
      recordBrokerAudit(input.database, entry, scopeDigest, entry.version, now);
    },
  };
}

function recordBrokerAudit(
  database: GatewayDatabase,
  entry: Parameters<NonNullable<CredentialGrantStore["recordBrokerage"]>>[0],
  scopeDigest: string,
  version: number,
  occurredAt: string,
): void {
  database.execute(`
    INSERT INTO gateway_credential_audit (
      id, scope_digest, name, purpose, version, action, result,
      actor_digest, task_digest, occurred_at
    ) VALUES (?, ?, ?, ?, ?, 'brokered', 'succeeded', ?, ?, ?)
  `, deriveGatewayId("credential-broker-audit", [
    entry.workerSessionId,
    entry.taskId,
    entry.name,
    occurredAt,
    randomUUID(),
  ].join("\0")),
  scopeDigest,
  entry.name,
  entry.purpose,
  version,
  deriveGatewayId("worker-session", entry.workerSessionId),
  deriveGatewayId("task", entry.taskId),
  occurredAt);
}

function readAssignmentByDigest(
  database: GatewayDatabase,
  workerSessionDigest: string,
  workerSessionId: string | null,
): TaskCredentialAssignment | null {
  const row = database.queryOne(`
    SELECT assignment.slot_id, assignment.credential_requirements_json,
      assignment.plugin_package_id, assignment.plugin_version,
      assignment.plugin_digest, assignment.plugin_node_type,
      assignment.plugin_credential_scopes,
      identity.worker_session_ref, identity.attempt_ref,
      identity.task_ref, identity.project_ref
    FROM gateway_task_credential_assignments AS assignment
    JOIN gateway_credential_assignment_identities AS identity
      ON identity.worker_session_id = assignment.worker_session_id
    WHERE assignment.worker_session_id = ? AND assignment.revoked_at IS NULL
  `, workerSessionDigest);
  if (!row) return null;
  const credentialRequirements = z.array(credentialDescriptorSchema).parse(
    JSON.parse(String(row.credential_requirements_json)),
  );
  const pluginCredentialScopes = readPluginCredentialScopes(row.plugin_credential_scopes);
  return {
    workerSessionId: workerSessionId ?? String(row.worker_session_ref),
    attemptId: String(row.attempt_ref),
    taskId: String(row.task_ref),
    projectId: String(row.project_ref),
    slotId: String(row.slot_id),
    pluginPackageId: nullableString(row.plugin_package_id),
    pluginVersion: nullableString(row.plugin_version),
    pluginDigest: nullableString(row.plugin_digest),
    pluginNodeType: nullableString(row.plugin_node_type),
    pluginCredentialScopes,
    credentialRequirements,
  };
}

export function createWorkerSessionRegistry(input: {
  now?: () => Date;
  defaultTtlMs?: number;
} = {}) {
  const sessions = new Map<string, IssuedWorkerSession>();
  const now = input.now ?? (() => new Date());
  const defaultTtlMs = input.defaultTtlMs ?? 15 * 60_000;
  return {
    issue(claims: WorkerSessionClaims, options: WorkerSessionIssueOptions = {}): string {
      const token = `htws_${randomBytes(32).toString("base64url")}`;
      const expiresAt = expiry(now(), options.ttlMs ?? defaultTtlMs);
      for (const [candidate, session] of sessions) {
        if (session.claims.workerSessionId === claims.workerSessionId) sessions.delete(candidate);
      }
      sessions.set(token, { claims: { ...claims }, expiresAt });
      return token;
    },
    async authenticate(
      authorization: string | null,
      service: ReturnType<typeof createCredentialGrantService>,
    ): Promise<WorkerSessionClaims | null> {
      const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
      const session = sessions.get(token);
      if (!session || Date.parse(session.expiresAt) <= now().getTime()) {
        if (session) sessions.delete(token);
        return null;
      }
      const claims = session.claims;
      const assignment = await service.findAssignment(claims.workerSessionId);
      if (!assignment
        || assignment.attemptId !== claims.attemptId
        || assignment.taskId !== claims.taskId
        || assignment.projectId !== claims.projectId
        || assignment.slotId !== claims.slotId) return null;
      return { ...claims };
    },
    revoke(token: string): void {
      sessions.delete(token);
    },
  };
}

export function createSqliteWorkerSessionRegistry(
  database: GatewayDatabase,
  service: ReturnType<typeof createCredentialGrantService>,
  input: {
    now?: () => Date;
    defaultTtlMs?: number;
  } = {},
) {
  const now = input.now ?? (() => new Date());
  const defaultTtlMs = input.defaultTtlMs ?? 15 * 60_000;
  return {
    async findToken(token: string): Promise<WorkerSessionRow | null> {
      if (!token) return null;
      const row = database.queryOne(`
        SELECT worker_session_id, attempt_id, task_id, project_id, slot_id, expires_at
        FROM gateway_worker_sessions
        WHERE token_hash = ? AND revoked_at IS NULL
          AND expires_at > ?
      `, hashWorkerSessionToken(token), now().toISOString());
      if (!row) return null;
      return {
        workerSessionId: String(row.worker_session_id),
        attemptId: String(row.attempt_id),
        taskId: String(row.task_id),
        projectId: String(row.project_id),
        slotId: String(row.slot_id),
        workerSessionDigest: String(row.worker_session_id),
        attemptDigest: String(row.attempt_id),
        taskDigest: String(row.task_id),
        projectDigest: String(row.project_id),
        expiresAt: String(row.expires_at),
      };
    },
    issue(claims: WorkerSessionClaims, options: WorkerSessionIssueOptions = {}): string {
      const token = `htws_${randomBytes(32).toString("base64url")}`;
      const issuedAt = now();
      const emittedAt = issuedAt.toISOString();
      const expiresAt = expiry(issuedAt, options.ttlMs ?? defaultTtlMs);
      database.transaction(() => {
        database.execute(`
          UPDATE gateway_worker_sessions SET revoked_at = ?
          WHERE worker_session_id = ? AND revoked_at IS NULL
        `, emittedAt, deriveGatewayId("worker-session", claims.workerSessionId));
        database.execute(`
          INSERT INTO gateway_worker_sessions (
            token_hash, worker_session_id, attempt_id, task_id, project_id, slot_id,
            created_at, expires_at, revoked_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
        `,
        hashWorkerSessionToken(token),
        deriveGatewayId("worker-session", claims.workerSessionId),
        deriveGatewayId("task-attempt", claims.attemptId),
        deriveGatewayId("task", claims.taskId),
        deriveGatewayId("project", claims.projectId),
        claims.slotId,
        emittedAt,
        expiresAt,
        );
      });
      return token;
    },
    async authenticate(authorization: string | null): Promise<WorkerSessionClaims | null> {
      const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
      const row = await this.findToken(token);
      if (!row) return null;
      const assignment = await service.readAssignmentByDigest(row.workerSessionDigest);
      if (!assignment
        || deriveGatewayId("task-attempt", assignment.attemptId) !== row.attemptDigest
        || deriveGatewayId("task", assignment.taskId) !== row.taskDigest
        || deriveGatewayId("project", assignment.projectId) !== row.projectDigest
        || assignment.slotId !== row.slotId) return null;
      return {
        workerSessionId: assignment.workerSessionId,
        attemptId: assignment.attemptId,
        taskId: assignment.taskId,
        projectId: assignment.projectId,
        slotId: assignment.slotId,
      };
    },
    revoke(token: string): void {
      database.execute(
        "UPDATE gateway_worker_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
        new Date().toISOString(),
        hashWorkerSessionToken(token),
      );
    },
    /**
     * 滑动续期：心跳时把 expires_at 往后推。
     * 常驻 Worker 依赖这个能力，否则 15 分钟 TTL 到期后必然 401。
     */
    renew(token: string, options: { ttlMs?: number } = {}): { expiresAt: string } | null {
      const tokenHash = hashWorkerSessionToken(token);
      const row = database.queryOne(`
        SELECT worker_session_id FROM gateway_worker_sessions
        WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?
      `, tokenHash, now().toISOString());
      if (!row) return null;
      const expiresAt = expiry(now(), options.ttlMs ?? defaultTtlMs);
      database.execute(
        "UPDATE gateway_worker_sessions SET expires_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
        expiresAt,
        tokenHash,
      );
      return { expiresAt };
    },
  };
}

function hashWorkerSessionToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function expiry(now: Date, ttlMs: number): string {
  if (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 24 * 60 * 60_000) {
    throw new Error("Worker session TTL must be between 1 ms and 24 hours");
  }
  return new Date(now.getTime() + ttlMs).toISOString();
}

function auditInput(
  assignment: TaskCredentialAssignment | null,
  credential: CredentialDescriptor,
  action: "granted" | "denied",
) {
  return {
    workerSessionId: assignment?.workerSessionId ?? "unbound",
    taskId: assignment?.taskId ?? "unbound",
    projectId: assignment?.projectId ?? "unbound",
    name: credential.name,
    purpose: credential.purpose,
    version: credential.version,
    action,
  };
}

async function recordDenial(
  store: CredentialGrantStore,
  input: Parameters<NonNullable<CredentialGrantStore["recordAudit"]>>[0],
): Promise<void> {
  try {
    await store.recordAudit?.(input);
  } catch {
    // A denial remains a denial even when its audit sink is unavailable.
  }
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function descriptorKey(credential: CredentialDescriptor): string {
  return [credential.name, credential.purpose, credential.version].join("\0");
}

function readPluginCredentialScopes(value: unknown): Array<{
  name: string;
  purpose: "database" | "git" | "license" | "mcp" | "other";
}> {
  try {
    return z.array(z.object({
      name: z.string().trim().min(1).max(191),
      purpose: z.enum(["database", "git", "license", "mcp", "other"]),
    }).strict()).max(32).parse(JSON.parse(String(value)));
  } catch {
    return [];
  }
}

function samePluginBinding(row: Record<string, unknown>, assignment: TaskCredentialAssignment): boolean {
  return String(row.plugin_package_id ?? "") === (assignment.pluginPackageId ?? "")
    && String(row.plugin_version ?? "") === (assignment.pluginVersion ?? "")
    && String(row.plugin_digest ?? "") === (assignment.pluginDigest ?? "")
    && String(row.plugin_node_type ?? "") === (assignment.pluginNodeType ?? "")
    && JSON.stringify(readPluginCredentialScopes(row.plugin_credential_scopes))
      === JSON.stringify(assignment.pluginCredentialScopes ?? []);
}
