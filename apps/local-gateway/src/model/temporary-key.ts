import { createHash, randomBytes } from "node:crypto";

import { z } from "zod";

import type { GatewayDatabase } from "../persistence/sqlite";
import { deriveGatewayPersistenceId } from "../persistence/gateway-id";

const modelKeyInputSchema = z.object({
  taskId: z.string().trim().min(1).max(191),
  companyId: z.string().trim().min(1).max(191),
  gatewayId: z.string().trim().min(1).max(191),
  haGroupId: z.string().regex(/^[a-f0-9]{32}$/u),
  nodeId: z.string().regex(/^[a-f0-9]{32}$/u),
  projectId: z.string().trim().min(1).max(191),
  siteId: z.string().regex(/^[a-f0-9]{32}$/u),
  routeId: z.string().regex(/^[a-f0-9]{32}$/u),
  routeVersion: z.number().int().positive().default(1),
  provider: z.string().trim().min(1).max(64).default("openai"),
  model: z.string().trim().min(1).max(191),
  expiresWithTask: z.literal(true),
}).strict();

const modelKeyScopeSchema = modelKeyInputSchema.omit({ expiresWithTask: true });

const revokeInputSchema = z.object({
  keyHash: z.string().regex(/^[a-f0-9]{64}$/u),
  inFlight: z.number().int().nonnegative(),
}).strict();

export type TaskModelKeyInput = z.input<typeof modelKeyInputSchema>;

export interface StoredTaskModelKey {
  keyHash: string;
  taskId: string;
  companyId: string;
  gatewayId: string;
  haGroupId: string;
  nodeId: string;
  projectId: string;
  siteId: string;
  routeId: string;
  routeVersion: number;
  provider: string;
  model: string;
  expiresWithTask: true;
  createdAt: string;
  revokedAt: string | null;
}

export interface TemporaryKeyStore {
  save(key: StoredTaskModelKey): Promise<void>;
  findActive(keyHash: string): Promise<StoredTaskModelKey | null>;
  listActive(): Promise<StoredTaskModelKey[]>;
  revoke(keyHash: string, revokedAt: string): Promise<void>;
}

export interface TemporaryKeyRequestLease {
  release(): void;
}

export interface TemporaryKeyRequestRegistry {
  claim(keyHash: string): TemporaryKeyRequestLease;
  inFlight(keyHash: string): number;
  revoke(keyHash: string): Promise<void>;
}

export interface TaskModelKey {
  token: string;
  keyHash: string;
}

export async function issueTaskModelKey(
  rawInput: TaskModelKeyInput,
  store: TemporaryKeyStore,
  now: () => Date = () => new Date(),
): Promise<TaskModelKey> {
  const input = modelKeyInputSchema.parse(rawInput);
  const token = `htmk_${randomBytes(32).toString("base64url")}`;
  const keyHash = hashModelKey(token);
  await store.save({
    keyHash,
    taskId: input.taskId,
    companyId: input.companyId,
    gatewayId: input.gatewayId,
    haGroupId: input.haGroupId,
    nodeId: input.nodeId,
    projectId: input.projectId,
    siteId: input.siteId,
    routeId: input.routeId,
    routeVersion: input.routeVersion,
    provider: input.provider,
    model: input.model,
    expiresWithTask: true,
    createdAt: now().toISOString(),
    revokedAt: null,
  });
  return { token, keyHash };
}

export async function revokeTaskModelKey(
  rawInput: z.input<typeof revokeInputSchema>,
  store: TemporaryKeyStore,
  now: () => Date = () => new Date(),
): Promise<{ revoked: true } | { revoked: false; reason: "settlement_pending" }> {
  const input = revokeInputSchema.parse(rawInput);
  if (input.inFlight > 0) return { revoked: false, reason: "settlement_pending" };
  const key = await store.findActive(input.keyHash);
  if (key) await store.revoke(input.keyHash, now().toISOString());
  return { revoked: true };
}

export function hashModelKey(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function createInMemoryTemporaryKeyStore(): TemporaryKeyStore & {
  snapshot(): readonly StoredTaskModelKey[];
} {
  const keys = new Map<string, StoredTaskModelKey>();
  return {
    async save(key) {
      keys.set(key.keyHash, { ...key });
    },
    async findActive(keyHash) {
      const key = keys.get(keyHash);
      return key && key.revokedAt === null ? { ...key } : null;
    },
    async listActive() {
      return [...keys.values()]
        .filter((key) => key.revokedAt === null)
        .map((key) => ({ ...key }));
    },
    async revoke(keyHash, revokedAt) {
      const key = keys.get(keyHash);
      if (key) keys.set(keyHash, { ...key, revokedAt });
    },
    snapshot() {
      return [...keys.values()].map((key) => ({ ...key }));
    },
  };
}

export function createSqliteTemporaryKeyStore(database: GatewayDatabase): TemporaryKeyStore {
  return {
    async save(rawKey) {
      const key = {
        ...rawKey,
        taskId: modelScopeDigest(rawKey.taskId),
        companyId: modelScopeDigest(rawKey.companyId),
        gatewayId: modelScopeDigest(rawKey.gatewayId),
        haGroupId: rawKey.haGroupId,
        nodeId: rawKey.nodeId,
        projectId: modelScopeDigest(rawKey.projectId),
        siteId: rawKey.siteId,
        routeId: rawKey.routeId,
      };
      database.execute(`
        INSERT INTO gateway_task_model_keys (
          key_hash, task_id, company_id, gateway_id, project_id,
          ha_group_id, node_id, site_id, route_id,
          route_version, provider, model, scope_version,
          expires_with_task, created_at, revoked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
      `,
      key.keyHash,
      key.taskId,
      key.companyId,
      key.gatewayId,
      key.projectId,
      key.haGroupId,
      key.nodeId,
      key.siteId,
      key.routeId,
      key.routeVersion,
      key.provider,
      key.model,
      key.expiresWithTask ? 1 : 0,
      key.createdAt,
      key.revokedAt,
      );
    },
    async findActive(keyHash) {
      const row = database.queryOne(`
        SELECT key_hash, task_id, company_id, gateway_id, project_id,
          ha_group_id, node_id, site_id, route_id,
          route_version, provider, model, created_at, revoked_at
        FROM gateway_task_model_keys
        WHERE key_hash = ? AND revoked_at IS NULL
      `, keyHash);
      return row ? mapStoredKey(row) : null;
    },
    async revoke(keyHash, revokedAt) {
      database.execute(
        "UPDATE gateway_task_model_keys SET revoked_at = ? WHERE key_hash = ? AND revoked_at IS NULL",
        revokedAt,
        keyHash,
      );
    },
    async listActive() {
      return database.queryAll(`
        SELECT key_hash, task_id, company_id, gateway_id, project_id,
          ha_group_id, node_id, site_id, route_id,
          route_version, provider, model, created_at, revoked_at
        FROM gateway_task_model_keys WHERE revoked_at IS NULL
      `).map(mapStoredKey);
    },
  };
}

export async function revokeTaskModelKeysForSite(
  input: { siteId: string; now?: Date },
  store: TemporaryKeyStore,
  requests?: TemporaryKeyRequestRegistry,
): Promise<number> {
  if (!/^[a-f0-9]{32}$/u.test(input.siteId)) {
    throw new Error("Model site ID must be a lowercase MD5");
  }
  const active = await store.listActive();
  let revoked = 0;
  for (const key of active) {
    if (key.siteId !== input.siteId) continue;
    if (requests) void requests.revoke(key.keyHash);
    await store.revoke(key.keyHash, (input.now ?? new Date()).toISOString());
    revoked += 1;
  }
  return revoked;
}

export function createTemporaryKeyRequestRegistry(): TemporaryKeyRequestRegistry {
  const active = new Map<string, number>();
  const revoked = new Map<string, Promise<void>>();
  const settleWaiters = new Map<string, Array<() => void>>();
  return {
    claim(keyHash) {
      if (revoked.has(keyHash)) {
        throw Object.assign(new Error("gateway_model_key_revoked"), {
          code: "gateway_model_key_revoked",
        });
      }
      active.set(keyHash, (active.get(keyHash) ?? 0) + 1);
      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          const remaining = Math.max(0, (active.get(keyHash) ?? 1) - 1);
          if (remaining === 0) active.delete(keyHash);
          else active.set(keyHash, remaining);
          if (remaining === 0) {
            for (const resolve of settleWaiters.get(keyHash) ?? []) resolve();
            settleWaiters.delete(keyHash);
          }
        },
      };
    },
    inFlight(keyHash) {
      return active.get(keyHash) ?? 0;
    },
    async revoke(keyHash) {
      if (revoked.has(keyHash)) return revoked.get(keyHash);
      let markSettled!: () => void;
      const settled = new Promise<void>((resolve) => {
        markSettled = resolve;
      });
      revoked.set(keyHash, settled);
      const pendingLease = active.get(keyHash) ?? 0;
      if (pendingLease === 0) {
        markSettled();
        return settled;
      }
      settleWaiters.set(keyHash, [...(settleWaiters.get(keyHash) ?? []), markSettled]);
      return settled;
    },
  };
}

export function modelKeyScopeMatches(
  stored: StoredTaskModelKey,
  rawExpected: z.input<typeof modelKeyScopeSchema>,
): true {
  const expected = modelKeyScopeSchema.parse(rawExpected);
  const actual: Record<string, string | number> = {
    taskId: stored.taskId,
    companyId: stored.companyId,
    gatewayId: stored.gatewayId,
    haGroupId: stored.haGroupId,
    nodeId: stored.nodeId,
    projectId: stored.projectId,
    siteId: stored.siteId,
    routeId: stored.routeId,
    routeVersion: stored.routeVersion,
    provider: stored.provider,
    model: stored.model,
  };
  if (Object.entries(expected).some(([name, value]) => actual[name] !== value)) {
    throw Object.assign(new Error("gateway_model_scope_mismatch"), {
      code: "gateway_model_scope_mismatch",
    });
  }
  return true;
}

export function revokeTaskModelKeysForTask(
  input: {
    taskId: string;
    now?: Date;
  },
  database: GatewayDatabase,
): void {
  const taskId = createHash("sha256")
    .update(`gateway-model-scope-v1\0${input.taskId}`, "utf8")
    .digest("hex");
  database.execute(
    "UPDATE gateway_task_model_keys SET revoked_at = ? WHERE task_id = ? AND revoked_at IS NULL",
    (input.now ?? new Date()).toISOString(),
    taskId,
  );
}

/** 模型作用域摘要：密钥表与预算账本必须用同一套 key，否则中继查不到预算。 */
export function modelScopeDigest(value: string): string {
  return createHash("sha256").update(`gateway-model-scope-v1\0${value}`, "utf8").digest("hex");
}

function mapStoredKey(row: Record<string, unknown>): StoredTaskModelKey {
  return {
    keyHash: String(row.key_hash),
    taskId: String(row.task_id),
    companyId: String(row.company_id),
    gatewayId: String(row.gateway_id),
    haGroupId: String(row.ha_group_id),
    nodeId: String(row.node_id),
    projectId: String(row.project_id),
    siteId: String(row.site_id),
    routeId: String(row.route_id),
    routeVersion: Number(row.route_version),
    provider: String(row.provider),
    model: String(row.model),
    expiresWithTask: true,
    createdAt: String(row.created_at),
    revokedAt: row.revoked_at === null ? null : String(row.revoked_at),
  };
}
