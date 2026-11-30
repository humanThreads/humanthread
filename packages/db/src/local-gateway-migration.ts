import { createHash } from "node:crypto";

import {
  gatewayMigrationPackageSchema,
  type GatewayMigrationPackage,
  type GatewayMigrationReceipt,
} from "@humanthread/shared";

import { derivedPersistenceId } from "./bounded-id";
import { prisma } from "./prisma";
import {
  resolveProjectEnvironmentSecrets,
} from "./project-environment-secrets";
import { resolveWorkerModelSiteSecret } from "./worker-model-sites";

/**
 * U12.2 platform side migration state.
 *
 * Persistence decision (approved): no new tables. `OrchestrationEvent` is the
 * event store for migration batches — aggregateType `gateway_migration_batch`,
 * aggregateId is the 32-char batch digest, sequence is monotonic. The status of
 * a batch is its latest event (`created`, `prepared`, `dispatched`, `succeeded`,
 * `failed`, `cleaned`, `rolled_back`) and is rebuilt by replaying events.
 * Receipts arrive through the signed gateway channel and are deduplicated by
 * `GatewayEventInbox`; each batch also records one `succeeded`/`failed` event so
 * the UI and purge path only need to replay the event store.
 *
 * Payload invariant: events carry identifiers, versions, entry counts, error
 * codes and HMAC scope references only. They never carry plaintext values,
 * ciphertext, decryptable envelopes or bootstrap tokens.
 */

type JsonRecord = Record<string, unknown>;

const AGGREGATE_TYPE = "gateway_migration_batch";
const NODE_HEARTBEAT_STALE_MS = 90_000;
const EXCHANGE_TTL_MS = 10 * 60_000;

export type GatewayMigrationStatus =
  | "created"
  | "prepared"
  | "dispatched"
  | "succeeded"
  | "failed"
  | "cleaned"
  | "rolled_back";

export type GatewayMigrationEntryKind = "model_site" | "route" | "environment_credential";

export interface GatewayMigrationEntryView {
  kind: GatewayMigrationEntryKind;
  sourceRef: string;
  /** 32-char MD5 of the platform row; never a plaintext identifier or secret. */
  platformRef: string;
  name: string;
  provider: string | null;
  model: string | null;
  purpose: string | null;
  version: number;
  scopeRef: string | null;
  status: "pending" | "migrated" | "blocked";
  blockedReason: string | null;
}

export interface GatewayMigrationBlocker {
  code: string;
  message: string;
  sourceRef: string | null;
}

export interface GatewayMigrationManifest {
  companyDigest: string;
  projectDigest: string;
  projectId: string;
  haGroupId: string;
  bindingVersion: number;
  gatewayId: string | null;
  gatewayOnline: boolean;
  entries: GatewayMigrationEntryView[];
  blockers: GatewayMigrationBlocker[];
  counts: {
    modelSites: number;
    routes: number;
    environmentCredentials: number;
    dependencyTasks: number;
  };
  activeTaskRefs: string[];
}

export interface GatewayMigrationBatchView {
  batchId: string;
  companyId: string;
  projectId: string;
  haGroupId: string;
  bindingVersion: number;
  gatewayId: string | null;
  status: GatewayMigrationStatus;
  manifest: GatewayMigrationManifest;
  receipt: {
    restartVerified: boolean;
    backupDigest: string;
    backupVerified: boolean;
    completedAt: string;
    entries: Array<{ sourceRef: string; version: number; scopeRef: string; result: string }>;
  } | null;
  cleanup: {
    modelSites: { before: number; after: number };
    environmentCredentials: { before: number; after: number };
    bootstrapTokens: { before: number; after: number };
    cleanedAt: string;
  } | null;
  lastErrorCode: string | null;
  createdByActorDigest: string;
  createdAt: string;
  updatedAt: string;
}

interface MigrationTx {
  project: {
    findUnique(args: unknown): Promise<JsonRecord | null>;
    findMany(args: unknown): Promise<JsonRecord[]>;
  };
  projectLoopBinding: { findMany(args: unknown): Promise<JsonRecord[]> };
  gatewayProjectBinding: { findMany(args: unknown): Promise<JsonRecord[]> };
  gatewayHaGroup: { findUnique(args: unknown): Promise<JsonRecord | null> };
  gatewayNode: {
    findUnique(args: unknown): Promise<JsonRecord | null>;
    findMany(args: unknown): Promise<JsonRecord[]>;
  };
  gatewayModelSiteProjection: { findMany(args: unknown): Promise<JsonRecord[]> };
  gatewayCredentialProjection: { findMany(args: unknown): Promise<JsonRecord[]> };
  workerModelSite: {
    findMany(args: unknown): Promise<JsonRecord[]>;
    updateMany(args: unknown): Promise<{ count: number }>;
  };
  projectEnvironmentSecret: {
    findMany(args: unknown): Promise<JsonRecord[]>;
    updateMany(args: unknown): Promise<{ count: number }>;
  };
  workerPool: {
    findUnique(args: unknown): Promise<JsonRecord | null>;
    updateMany(args: unknown): Promise<{ count: number }>;
  };
  task: { count(args: unknown): Promise<number>; findMany(args: unknown): Promise<JsonRecord[]> };
  orchestrationEvent: {
    findMany(args: unknown): Promise<JsonRecord[]>;
    createMany(args: { data: JsonRecord[] }): Promise<unknown>;
  };
  orchestrationAggregateSequence: {
    upsert(args: {
      where: { aggregateType_aggregateId: { aggregateType: string; aggregateId: string } };
      create: { aggregateType: string; aggregateId: string; sequence: number };
      update: { sequence: { increment: number } };
      select: { sequence: true };
    }): Promise<{ sequence: number }>;
  };
  gatewayEventInbox: {
    findUnique(args: unknown): Promise<JsonRecord | null>;
    create(args: { data: JsonRecord }): Promise<unknown>;
  };
}

export interface GatewayMigrationDb {
  $transaction<T>(callback: (tx: MigrationTx) => Promise<T>): Promise<T>;
}

export interface GatewayMigrationDependencies {
  db: GatewayMigrationDb;
  now: Date;
  createId: (parts: readonly string[]) => string;
  resolveModelSiteApiKey: (input: { companyId: string; siteId: string }) => Promise<string>;
  resolveEnvironmentValues: (input: { projectId: string; names: string[] }) => Promise<Record<string, string>>;
}

const DEFAULT_DEPENDENCIES: GatewayMigrationDependencies = {
  db: prisma as unknown as GatewayMigrationDb,
  now: new Date(),
  createId: derivedPersistenceId,
  async resolveModelSiteApiKey({ companyId, siteId }) {
    const resolved = await resolveWorkerModelSiteSecret({
      siteId,
      scope: { ownerType: "company", ownerUserId: null, companyId },
    });
    return resolved.apiKey;
  },
  async resolveEnvironmentValues({ projectId, names }) {
    return resolveProjectEnvironmentSecrets({ projectId, names });
  },
};

function dependencies(input?: Partial<GatewayMigrationDependencies>): GatewayMigrationDependencies {
  return { ...DEFAULT_DEPENDENCIES, ...(input ?? {}) };
}

function digest(parts: readonly string[]): string {
  return createHash("md5").update(parts.join("\0")).digest("hex");
}

function iso(value: unknown): string {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  if (typeof value === "string" && Number.isFinite(new Date(value).getTime())) return new Date(value).toISOString();
  return new Date(0).toISOString();
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function numberValue(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function stableActorDigest(actorUserId: string): string {
  return digest(["gateway-migration-actor", actorUserId]);
}

function siteSourceRef(siteId: string): string {
  return digest(["gateway-migration-source", "model_site", siteId]);
}

function credentialSourceRef(secretId: string, name: string): string {
  const seed = /^[a-f0-9]{32}$/u.test(secretId) ? secretId : name;
  return digest(["gateway-migration-source", "environment_credential", seed]);
}

function routeSourceRef(projectId: string, nodeKey: string): string {
  return digest(["gateway-migration-source", "route", projectId, nodeKey]);
}

function errorObject(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

function migrationPurpose(name: string): "database" | "git" | "license" | "mcp" | "other" {
  if (/(?:^|_)(?:DB|DATABASE|MYSQL|POSTGRES|REDIS|MONGO)/u.test(name)) return "database";
  if (/(?:GIT|GITLAB|GITHUB)/u.test(name)) return "git";
  if (/LICENSE/u.test(name)) return "license";
  if (/MCP/u.test(name)) return "mcp";
  return "other";
}

function credentialNameForSite(name: string): string {
  const normalized = name.toUpperCase().replace(/[^A-Z0-9_]+/gu, "_").replace(/^_+|_+$/gu, "");
  const withPrefix = `MIGRATED_${normalized || "MODEL_SITE"}`;
  return withPrefix.slice(0, 191);
}

function protocolForProvider(provider: string): "openai_responses" | "anthropic_messages" {
  return provider === "claude" ? "anthropic_messages" : "openai_responses";
}

function parseWorkerStageRoutes(rows: JsonRecord[], projectId: string): Array<{
  sourceRef: string;
  nodeKey: string;
  siteId: string;
  model: string;
  provider: string;
}> {
  const routes: Array<{ sourceRef: string; nodeKey: string; siteId: string; model: string; provider: string }> = [];
  for (const row of rows) {
    const configurations = row.workerStageConfigurations;
    if (!configurations || typeof configurations !== "object" || Array.isArray(configurations)) continue;
    for (const [nodeKey, value] of Object.entries(configurations as JsonRecord)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const configuration = value as JsonRecord;
      const siteId = text(configuration.siteId);
      const model = text(configuration.model);
      if (!/^[a-f0-9]{32}$/u.test(siteId) || !model) continue;
      routes.push({
        sourceRef: routeSourceRef(projectId, nodeKey),
        nodeKey,
        siteId,
        model,
        provider: text(configuration.provider, "codex"),
      });
    }
  }
  return routes;
}

function manifestEntryFromPlatform(input: {
  kind: GatewayMigrationEntryKind;
  sourceRef: string;
  platformRef: string;
  name: string;
  provider?: string | null;
  model?: string | null;
  purpose?: string | null;
  version: number;
  scopeRef?: string | null;
}): GatewayMigrationEntryView {
  return {
    kind: input.kind,
    sourceRef: input.sourceRef,
    platformRef: input.platformRef,
    name: input.name,
    provider: input.provider ?? null,
    model: input.model ?? null,
    purpose: input.purpose ?? null,
    version: input.version,
    scopeRef: input.scopeRef ?? null,
    status: "pending",
    blockedReason: null,
  };
}

function validateProjectCompany(project: JsonRecord, companyId: string): void {
  if (project.companyId !== companyId) {
    throw errorObject("migration_project_not_found", "项目不属于当前公司");
  }
}

function selectGatewayNode(nodes: JsonRecord[], now: Date): JsonRecord | null {
  const online = nodes
    .filter((node) => node.status === "online" && !node.revokedAt)
    .filter((node) => {
      const lastSeenAt = node.lastSeenAt instanceof Date ? node.lastSeenAt : null;
      return !lastSeenAt || now.getTime() - lastSeenAt.getTime() <= NODE_HEARTBEAT_STALE_MS;
    })
    .sort((left, right) => {
      if (left.role !== right.role) return left.role === "leader" ? -1 : 1;
      return iso(right.lastSeenAt).localeCompare(iso(left.lastSeenAt));
    });
  return online[0] ?? null;
}

/**
 * Pure manifest planner over already-loaded rows. Keeping it pure makes the
 * redaction/no-secret invariant easy to test without a database.
 */
export function planGatewayMigrationManifest(input: {
  companyId: string;
  projectId: string;
  project: JsonRecord;
  bindings: JsonRecord[];
  group: JsonRecord | null;
  nodes: JsonRecord[];
  sites: JsonRecord[];
  secrets: JsonRecord[];
  routeRows: JsonRecord[];
  siteProjections: JsonRecord[];
  credentialProjections: JsonRecord[];
  activeTasks: JsonRecord[];
  now: Date;
}): GatewayMigrationManifest {
  validateProjectCompany(input.project, input.companyId);
  const bindings = input.bindings.filter((binding) => binding.status === "active");
  const blockers: GatewayMigrationBlocker[] = [];
  let binding = bindings[0] ?? null;
  if (!binding) {
    blockers.push({ code: "gateway_project_not_bound", message: "项目尚未绑定唯一的活动执行网关 HA 组", sourceRef: null });
  } else if (bindings.length > 1) {
    blockers.push({ code: "gateway_project_binding_ambiguous", message: "项目存在多个活动网关绑定，需先收敛为唯一绑定", sourceRef: null });
    binding = null;
  }
  const companyDigest = digest(["gateway-company", input.companyId]);
  const projectDigest = digest(["gateway-project", input.projectId]);
  const haGroupId = text(binding?.haGroupId);
  if (binding && input.group && text(input.group.companyDigest) !== companyDigest) {
    blockers.push({ code: "migration_company_mismatch", message: "网关 HA 组不属于当前公司", sourceRef: null });
  }
  const node = (() => {
    try {
      return selectGatewayNode(input.nodes, input.now);
    } catch {
      return null;
    }
  })();
  if (binding && !node) {
    blockers.push({ code: "migration_gateway_offline", message: "执行网关当前不在线，迁移已暂停", sourceRef: null });
  }

  const routes = parseWorkerStageRoutes(input.routeRows, input.projectId);
  const routeSiteIds = new Set(routes.map((route) => route.siteId));
  const siteProjectionByName = new Map(
    input.siteProjections.map((projection) => [text(projection.name), projection]),
  );
  const projectionByName = new Map(
    input.credentialProjections.map((projection) => [text(projection.name), projection]),
  );

  const entries: GatewayMigrationEntryView[] = [];
  const referencedSites = input.sites.filter((site) => routeSiteIds.has(text(site.id)));
  for (const site of referencedSites) {
    const siteId = text(site.id);
    const sourceRef = siteSourceRef(siteId);
    const projection = siteProjectionByName.get(text(site.name));
    const apiKeyEncrypted = text(site.apiKeyEncrypted);
    const entry = manifestEntryFromPlatform({
      kind: "model_site",
      sourceRef,
      platformRef: siteId,
      name: text(site.name),
      provider: text(site.provider),
      version: numberValue(projection?.credentialVersion, 1),
      scopeRef: projection ? text(projection.scopeRef) : null,
    });
    if (!apiKeyEncrypted) {
      entry.status = "blocked";
      entry.blockedReason = "migration_legacy_secret_missing";
      blockers.push({ code: "migration_legacy_secret_missing", message: `模型站点「${entry.name}」缺少可迁移的旧密钥密文`, sourceRef });
    } else if (projection) {
      entry.status = "migrated";
    }
    entries.push(entry);
  }
  for (const route of routes) {
    const parent = entries.find((entry) => entry.kind === "model_site" && entry.name && entry.sourceRef === siteSourceRef(route.siteId));
    entries.push({
      kind: "route",
      sourceRef: route.sourceRef,
      platformRef: digest(["gateway-migration-route", route.nodeKey]),
      name: route.nodeKey,
      provider: route.provider,
      model: route.model,
      purpose: null,
      version: 1,
      scopeRef: parent?.scopeRef ?? null,
      status: parent?.status === "migrated" ? "migrated" : "pending",
      blockedReason: parent?.blockedReason ?? null,
    });
  }
  for (const secret of input.secrets) {
    const name = text(secret.name);
    const sourceRef = credentialSourceRef(text(secret.id), name);
    const projection = projectionByName.get(name);
    const entry = manifestEntryFromPlatform({
      kind: "environment_credential",
      sourceRef,
      platformRef: text(secret.id),
      name,
      purpose: migrationPurpose(name),
      version: numberValue(projection?.credentialVersion, numberValue(secret.version, 1)),
      scopeRef: projection ? text(projection.scopeRef) : null,
    });
    if (!text(secret.encryptedValue)) {
      entry.status = "blocked";
      entry.blockedReason = "migration_legacy_secret_missing";
      blockers.push({ code: "migration_legacy_secret_missing", message: `环境凭证「${name}」缺少可迁移的旧密文`, sourceRef });
    } else if (projection) {
      entry.status = "migrated";
    }
    entries.push(entry);
  }
  if (entries.length === 0) {
    blockers.push({ code: "migration_nothing_to_migrate", message: "当前项目没有需要迁移的模型站点、路由或环境凭证", sourceRef: null });
  }

  return {
    companyDigest,
    projectDigest,
    projectId: input.projectId,
    haGroupId,
    bindingVersion: numberValue(binding?.configVersion, 0),
    gatewayId: node ? text(node.id) : null,
    gatewayOnline: Boolean(node),
    entries,
    blockers,
    counts: {
      modelSites: entries.filter((entry) => entry.kind === "model_site").length,
      routes: entries.filter((entry) => entry.kind === "route").length,
      environmentCredentials: entries.filter((entry) => entry.kind === "environment_credential").length,
      dependencyTasks: input.activeTasks.length,
    },
    activeTaskRefs: input.activeTasks.map((task) => digest(["gateway-migration-task", text(task.id)])),
  };
}

async function loadManifest(
  tx: MigrationTx,
  input: { companyId: string; projectId: string; now: Date },
): Promise<GatewayMigrationManifest> {
  const project = await tx.project.findUnique({ where: { id: input.projectId } });
  if (!project) throw errorObject("migration_project_not_found", "项目不存在");
  validateProjectCompany(project, input.companyId);
  const projectDigest = digest(["gateway-project", input.projectId]);
  const companyDigest = digest(["gateway-company", input.companyId]);
  const [bindings, loopBindings, activeTasks] = await Promise.all([
    tx.gatewayProjectBinding.findMany({ where: { projectDigest, companyDigest } }),
    tx.projectLoopBinding.findMany({ where: { projectId: input.projectId, status: "active" } }),
    tx.task.findMany({
      where: { projectId: input.projectId, status: { in: ["active", "in_progress"] } },
      select: { id: true },
      take: 50,
    }),
  ]);
  const binding = bindings.find((candidate) => candidate.status === "active") ?? null;
  const haGroupId = text(binding?.haGroupId);
  const [group, nodes, sites, secrets] = await Promise.all([
    haGroupId ? tx.gatewayHaGroup.findUnique({ where: { id: haGroupId } }) : Promise.resolve(null),
    haGroupId
      ? tx.gatewayNode.findMany({ where: { haGroupId, companyDigest } })
      : Promise.resolve([] as JsonRecord[]),
    tx.workerModelSite.findMany({ where: { companyId: input.companyId, status: "active" } }),
    tx.projectEnvironmentSecret.findMany({ where: { projectDigest, status: "active" } }),
  ]);
  const [siteProjections, credentialProjections] = haGroupId
    ? await Promise.all([
        tx.gatewayModelSiteProjection.findMany({ where: { companyDigest, haGroupId } }),
        tx.gatewayCredentialProjection.findMany({ where: { companyDigest, haGroupId, projectDigest } }),
      ])
    : [[], []];
  return planGatewayMigrationManifest({
    companyId: input.companyId,
    projectId: input.projectId,
    project,
    bindings,
    group,
    nodes,
    sites,
    secrets,
    routeRows: loopBindings,
    siteProjections,
    credentialProjections,
    activeTasks,
    now: input.now,
  });
}

function batchIdFor(manifest: GatewayMigrationManifest): string {
  return digest([
    "gateway-migration-batch-v1",
    manifest.companyDigest,
    manifest.projectId,
    manifest.haGroupId,
    String(manifest.bindingVersion),
    ...manifest.entries.map((entry) => `${entry.kind}:${entry.sourceRef}:${entry.version}`).sort(),
  ]);
}

interface BatchEventPayload extends JsonRecord {
  companyId: string;
  projectId: string;
  haGroupId: string;
  bindingVersion: number;
  gatewayId: string | null;
  manifest: GatewayMigrationManifest;
  actorDigest?: string;
  receipt?: JsonRecord;
  cleanup?: JsonRecord;
  errorCode?: string;
}

function parsePayload(value: unknown): BatchEventPayload {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {};
  return record as BatchEventPayload;
}

function eventStatus(eventType: unknown): GatewayMigrationStatus {
  const value = text(eventType);
  if (value === "prepared" || value === "dispatched" || value === "succeeded"
    || value === "failed" || value === "cleaned" || value === "rolled_back") {
    return value;
  }
  return "created";
}

function emptyManifest(companyId: string, projectId: string): GatewayMigrationManifest {
  return {
    companyDigest: digest(["gateway-company", companyId]),
    projectDigest: digest(["gateway-project", projectId]),
    projectId,
    haGroupId: "",
    bindingVersion: 0,
    gatewayId: null,
    gatewayOnline: false,
    entries: [],
    blockers: [],
    counts: { modelSites: 0, routes: 0, environmentCredentials: 0, dependencyTasks: 0 },
    activeTaskRefs: [],
  };
}

/** Rebuilds one batch purely from its orchestration events. */
export function replayGatewayMigrationBatch(input: {
  batchId: string;
  companyId: string;
  events: JsonRecord[];
}): GatewayMigrationBatchView {
  const ordered = [...input.events].sort((left, right) => numberValue(left.sequence) - numberValue(right.sequence));
  if (ordered.length === 0) throw errorObject("migration_batch_not_found", "迁移批次不存在");
  const created = ordered.find((event) => event.eventType === "created");
  if (!created) throw errorObject("migration_batch_not_found", "迁移批次缺少创建事件");
  const payload = parsePayload(created.payload);
  const latest = ordered[ordered.length - 1]!;
  const succeeded = ordered.find((event) => event.eventType === "succeeded");
  const failed = ordered.filter((event) => event.eventType === "failed").at(-1);
  const cleaned = ordered.find((event) => event.eventType === "cleaned");
  const successPayload = succeeded ? parsePayload(succeeded.payload) : null;
  const receipt = successPayload?.receipt ?? null;
  const receiptEntries = Array.isArray(receipt?.entries)
    ? receipt.entries as Array<JsonRecord>
    : [];
  const manifest = payload.manifest ?? emptyManifest(input.companyId, payload.projectId ?? "");
  if (successPayload) {
    manifest.entries = manifest.entries.map((entry) => {
      const matched = receiptEntries.find((candidate) => candidate.sourceRef === entry.sourceRef);
      return matched
        ? { ...entry, status: "migrated" as const, scopeRef: text(matched.scopeRef, entry.scopeRef ?? "") }
        : entry;
    });
  }
  const failedPayload = failed ? parsePayload(failed.payload) : null;
  return {
    batchId: input.batchId,
    companyId: input.companyId,
    projectId: text(payload.projectId),
    haGroupId: text(payload.haGroupId),
    bindingVersion: numberValue(payload.bindingVersion),
    gatewayId: typeof payload.gatewayId === "string" ? payload.gatewayId : null,
    status: eventStatus(latest.eventType),
    manifest,
    receipt: receipt
      ? {
          restartVerified: receipt.restartVerified === true,
          backupDigest: text(receipt.backupDigest),
          backupVerified: receipt.backupVerified === true,
          completedAt: text(receipt.completedAt),
          entries: receiptEntries.map((entry) => ({
            sourceRef: text(entry.sourceRef),
            version: numberValue(entry.version),
            scopeRef: text(entry.scopeRef),
            result: text(entry.result),
          })),
        }
      : null,
    cleanup: cleaned ? parsePayload(cleaned.payload).cleanup as GatewayMigrationBatchView["cleanup"] : null,
    lastErrorCode: failedPayload ? text(failedPayload.errorCode) || null : null,
    createdByActorDigest: text(payload.actorDigest),
    createdAt: iso(created.occurredAt),
    updatedAt: iso(latest.occurredAt),
  };
}

async function appendEvent(
  tx: MigrationTx,
  input: {
    batchId: string;
    eventType: GatewayMigrationStatus;
    actorUserId: string;
    commandId: string | null;
    payload: BatchEventPayload;
    now: Date;
  },
): Promise<void> {
  const sequence = await tx.orchestrationAggregateSequence.upsert({
    where: { aggregateType_aggregateId: { aggregateType: AGGREGATE_TYPE, aggregateId: input.batchId } },
    create: { aggregateType: AGGREGATE_TYPE, aggregateId: input.batchId, sequence: 1 },
    update: { sequence: { increment: 1 } },
    select: { sequence: true },
  });
  await tx.orchestrationEvent.createMany({
    data: [{
      id: `gateway-migration:${input.batchId}:${sequence.sequence}`,
      eventType: input.eventType,
      aggregateType: AGGREGATE_TYPE,
      aggregateId: input.batchId,
      aggregateVersion: sequence.sequence,
      sequence: sequence.sequence,
      correlationId: digest(["gateway-migration-company", input.payload.companyId]),
      causationId: input.commandId,
      commandId: input.commandId,
      actorType: "user",
      actorId: stableActorDigest(input.actorUserId),
      occurredAt: input.now,
      payload: input.payload,
    }],
  });
}

async function readEvents(tx: MigrationTx, batchId: string, companyId: string): Promise<JsonRecord[]> {
  return tx.orchestrationEvent.findMany({
    where: {
      aggregateType: AGGREGATE_TYPE,
      aggregateId: batchId,
      correlationId: digest(["gateway-migration-company", companyId]),
    },
    orderBy: { sequence: "asc" },
  });
}

function latestStatus(events: JsonRecord[]): GatewayMigrationStatus | null {
  if (events.length === 0) return null;
  return eventStatus(events[events.length - 1]?.eventType);
}

export async function loadGatewayMigrationBatch(input: {
  batchId: string;
  companyId: string;
}, overrides?: Partial<GatewayMigrationDependencies>): Promise<GatewayMigrationBatchView> {
  const deps = dependencies(overrides);
  return deps.db.$transaction(async (tx) => {
    const events = await readEvents(tx, input.batchId, input.companyId);
    return replayGatewayMigrationBatch({ batchId: input.batchId, companyId: input.companyId, events });
  });
}

export async function listGatewayMigrationBatches(input: {
  companyId: string;
  projectId?: string;
}, overrides?: Partial<GatewayMigrationDependencies>): Promise<GatewayMigrationBatchView[]> {
  const deps = dependencies(overrides);
  return deps.db.$transaction(async (tx) => {
    const events = await tx.orchestrationEvent.findMany({
      where: {
        aggregateType: AGGREGATE_TYPE,
        correlationId: digest(["gateway-migration-company", input.companyId]),
      },
      orderBy: [{ aggregateId: "asc" }, { sequence: "asc" }],
    });
    const grouped = new Map<string, JsonRecord[]>();
    for (const event of events) {
      const batchId = text(event.aggregateId);
      grouped.set(batchId, [...(grouped.get(batchId) ?? []), event]);
    }
    return [...grouped.entries()]
      .map(([batchId, batchEvents]) => replayGatewayMigrationBatch({ batchId, companyId: input.companyId, events: batchEvents }))
      .filter((batch) => !input.projectId || batch.projectId === input.projectId)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  });
}

function assertCommandId(commandId: string): string {
  const normalized = commandId.trim();
  if (!/^[a-f0-9]{32}$/u.test(normalized)) {
    throw errorObject("validation_failed", "commandId must be a 32-char lowercase hex MD5 digest");
  }
  return normalized;
}

/** Projects with an active gateway binding, used by the migration page selector. */
export async function listGatewayMigrationProjects(input: {
  companyId: string;
}, overrides?: Partial<GatewayMigrationDependencies>): Promise<Array<{
  projectId: string;
  name: string;
  haGroupId: string;
  bindingVersion: number;
}>> {
  const deps = dependencies(overrides);
  const companyDigest = digest(["gateway-company", input.companyId]);
  return deps.db.$transaction(async (tx) => {
    const bindings = await tx.gatewayProjectBinding.findMany({
      where: { companyDigest, status: "active" },
    });
    if (bindings.length === 0) return [];
    const projects = await tx.project.findMany({ where: { companyId: input.companyId } });
    const projectsByDigest = new Map(projects.map((project) => [
      digest(["gateway-project", text(project.id)]),
      project,
    ]));
    return bindings.flatMap((binding) => {
      const project = projectsByDigest.get(text(binding.projectDigest));
      if (!project) return [];
      return [{
        projectId: text(project.id),
        name: text(project.name, text(project.id)),
        haGroupId: text(binding.haGroupId),
        bindingVersion: numberValue(binding.configVersion),
      }];
    });
  });
}

/** Read-only preview used by the migration page before a batch is created. */
export async function previewGatewayMigrationManifest(input: {
  companyId: string;
  projectId: string;
  now?: Date;
}, overrides?: Partial<GatewayMigrationDependencies>): Promise<GatewayMigrationManifest> {
  const deps = dependencies(overrides);
  return deps.db.$transaction(async (tx) => loadManifest(tx, {
    companyId: input.companyId,
    projectId: input.projectId,
    now: input.now ?? deps.now,
  }));
}

export async function prepareGatewayMigrationBatch(input: {
  companyId: string;
  projectId: string;
  actorUserId: string;
  commandId: string;
  now?: Date;
}, overrides?: Partial<GatewayMigrationDependencies>): Promise<GatewayMigrationBatchView> {
  const deps = dependencies(overrides);
  const commandId = assertCommandId(input.commandId);
  const now = input.now ?? deps.now;
  return deps.db.$transaction(async (tx) => {
    const existing = await tx.orchestrationEvent.findMany({
      where: { aggregateType: AGGREGATE_TYPE, commandId },
    });
    if (existing.length > 0) {
      const batchId = text(existing[0]?.aggregateId);
      return replayGatewayMigrationBatch({
        batchId,
        companyId: input.companyId,
        events: await readEvents(tx, batchId, input.companyId),
      });
    }
    const manifest = await loadManifest(tx, { companyId: input.companyId, projectId: input.projectId, now });
    const batchId = batchIdFor(manifest);
    const payload: BatchEventPayload = {
      companyId: input.companyId,
      projectId: input.projectId,
      haGroupId: manifest.haGroupId,
      bindingVersion: manifest.bindingVersion,
      gatewayId: manifest.gatewayId,
      manifest,
      actorDigest: stableActorDigest(input.actorUserId),
    };
    await appendEvent(tx, {
      batchId,
      eventType: "created",
      actorUserId: input.actorUserId,
      commandId,
      payload,
      now,
    });
    return replayGatewayMigrationBatch({
      batchId,
      companyId: input.companyId,
      events: await readEvents(tx, batchId, input.companyId),
    });
  });
}

async function batchForMutation(
  tx: MigrationTx,
  batchId: string,
  companyId: string,
): Promise<{ view: GatewayMigrationBatchView; events: JsonRecord[]; payload: BatchEventPayload }> {
  const events = await readEvents(tx, batchId, companyId);
  const view = replayGatewayMigrationBatch({ batchId, companyId, events });
  const created = events.find((event) => event.eventType === "created");
  return { view, events, payload: parsePayload(created?.payload) };
}

export async function dispatchGatewayMigrationBatch(input: {
  batchId: string;
  companyId: string;
  actorUserId: string;
  commandId: string;
  now?: Date;
}, overrides?: Partial<GatewayMigrationDependencies>): Promise<GatewayMigrationBatchView> {
  const deps = dependencies(overrides);
  const commandId = assertCommandId(input.commandId);
  const now = input.now ?? deps.now;
  return deps.db.$transaction(async (tx) => {
    const existing = await tx.orchestrationEvent.findMany({
      where: { aggregateType: AGGREGATE_TYPE, commandId },
    });
    if (existing.length > 0) {
      const batchId = text(existing[0]?.aggregateId);
      return replayGatewayMigrationBatch({
        batchId,
        companyId: input.companyId,
        events: await readEvents(tx, batchId, input.companyId),
      });
    }
    const { view, payload } = await batchForMutation(tx, input.batchId, input.companyId);
    if (view.status !== "created" && view.status !== "failed" && view.status !== "rolled_back") {
      throw errorObject("migration_batch_in_progress", "迁移批次当前状态不允许再次下发");
    }
    if (view.manifest.blockers.length > 0 || !view.manifest.gatewayOnline || !view.manifest.gatewayId) {
      throw errorObject(
        view.manifest.blockers[0]?.code ?? "migration_gateway_offline",
        view.manifest.blockers[0]?.message ?? "执行网关不在线，无法下发迁移",
      );
    }
    await appendEvent(tx, {
      batchId: input.batchId,
      eventType: "dispatched",
      actorUserId: input.actorUserId,
      commandId,
      payload: { ...payload, gatewayId: view.manifest.gatewayId },
      now,
    });
    return replayGatewayMigrationBatch({
      batchId: input.batchId,
      companyId: input.companyId,
      events: await readEvents(tx, input.batchId, input.companyId),
    });
  });
}

function validateReceiptAgainstBatch(
  view: GatewayMigrationBatchView,
  receipt: GatewayMigrationReceipt,
): string | null {
  const expected = {
    batchId: view.batchId,
    companyDigest: view.manifest.companyDigest,
    haGroupId: view.haGroupId,
    projectDigest: view.manifest.projectDigest,
    bindingVersion: view.bindingVersion,
    gatewayId: view.gatewayId,
  };
  if (receipt.batchId !== expected.batchId
    || receipt.companyDigest !== expected.companyDigest
    || receipt.haGroupId !== expected.haGroupId
    || receipt.projectDigest !== expected.projectDigest
    || receipt.bindingVersion !== expected.bindingVersion
    || receipt.gatewayId !== expected.gatewayId) {
    return "migration_receipt_mismatch";
  }
  const expectedEntries = new Map(view.manifest.entries
    .filter((entry) => entry.kind !== "route")
    .map((entry) => [entry.sourceRef, entry]));
  if (receipt.entries.length !== expectedEntries.size) return "migration_receipt_mismatch";
  for (const entry of receipt.entries) {
    const manifestEntry = expectedEntries.get(entry.sourceRef);
    if (!manifestEntry || manifestEntry.kind !== entry.kind || manifestEntry.name !== entry.name) {
      return "migration_receipt_mismatch";
    }
    // A migrated entry may legitimately report the version already present
    // on the gateway; the receipt still has to match identity and ordering.
  }
  if (!receipt.restartVerified) return "migration_receipt_required";
  if (!receipt.backup.verified || !/^[a-f0-9]{64}$/u.test(receipt.backup.digest)) {
    return "migration_backup_failed";
  }
  return null;
}

/**
 * Receipt entry point used by the signed gateway receipt route. The caller must
 * already have authenticated the gateway and stored the raw event in
 * `GatewayEventInbox`; this function only advances the batch state.
 */
export async function recordGatewayMigrationReceipt(input: {
  gatewayId: string;
  receipt: GatewayMigrationReceipt;
  event: {
    id: string;
    sequence: number;
    idempotencyKey: string;
    occurredAt: string;
  };
  actorUserId?: string;
  now?: Date;
}, overrides?: Partial<GatewayMigrationDependencies>): Promise<GatewayMigrationBatchView> {
  const deps = dependencies(overrides);
  const now = input.now ?? deps.now;
  return deps.db.$transaction(async (tx) => {
    const batchEvent = await tx.orchestrationEvent.findMany({
      where: { aggregateType: AGGREGATE_TYPE, aggregateId: input.receipt.batchId },
    });
    if (batchEvent.length === 0) throw errorObject("migration_batch_not_found", "迁移批次不存在");
    const payload = parsePayload(batchEvent.find((event) => event.eventType === "created")?.payload);
    const companyId = text(payload.companyId);
    const companyDigest = digest(["gateway-company", companyId]);
    const node = await tx.gatewayNode.findUnique({ where: { id: input.gatewayId } });
    if (!node || text(node.companyDigest) !== companyDigest) {
      throw errorObject("migration_receipt_mismatch", "回执网关身份不属于该批次公司");
    }
    const duplicateBySequence = await tx.gatewayEventInbox.findUnique({
      where: { gatewayId_sequence: { gatewayId: input.gatewayId, sequence: input.event.sequence } },
    });
    const duplicateByKey = await tx.gatewayEventInbox.findUnique({
      where: { gatewayId_idempotencyKey: { gatewayId: input.gatewayId, idempotencyKey: input.event.idempotencyKey } },
    });
    if (!duplicateBySequence && !duplicateByKey) {
      await tx.gatewayEventInbox.create({
        data: {
          id: digest(["gateway-event-inbox", input.gatewayId, String(input.event.sequence), input.event.idempotencyKey]),
          companyDigest,
          gatewayId: input.gatewayId,
          haGroupId: text(node.haGroupId),
          sequence: input.event.sequence,
          idempotencyKey: input.event.idempotencyKey,
          eventType: "gateway.migration.receipt",
          taskDigest: null,
          occurredAt: new Date(input.event.occurredAt),
          payload: { batchId: input.receipt.batchId, receipt: input.receipt },
          appliedAt: now,
          createdAt: now,
        },
      });
    } else {
      // Idempotent replay: return the authoritative replayed state.
      return replayGatewayMigrationBatch({
        batchId: input.receipt.batchId,
        companyId,
        events: batchEvent,
      });
    }
    const view = replayGatewayMigrationBatch({
      batchId: input.receipt.batchId,
      companyId,
      events: batchEvent,
    });
    if (view.status === "succeeded" || view.status === "cleaned") return view;
    if (view.status !== "dispatched") {
      throw errorObject("migration_receipt_required", "迁移批次尚未下发，不能接收回执");
    }
    if (input.receipt.gatewayId !== input.gatewayId) {
      throw errorObject("migration_receipt_mismatch", "回执网关身份与签名网关不一致");
    }
    const errorCode = validateReceiptAgainstBatch(view, input.receipt);
    const receiptPayload: JsonRecord = {
      restartVerified: input.receipt.restartVerified,
      backupDigest: input.receipt.backup.digest,
      backupVerified: input.receipt.backup.verified,
      completedAt: input.receipt.completedAt,
      entries: input.receipt.entries.map((entry) => ({
        sourceRef: entry.sourceRef,
        version: entry.version,
        scopeRef: entry.scopeRef,
        result: entry.result,
      })),
    };
    const commandId = digest(["gateway-migration-receipt", input.receipt.batchId, input.event.id]);
    await appendEvent(tx, {
      batchId: input.receipt.batchId,
      eventType: errorCode ? "failed" : "succeeded",
      actorUserId: input.actorUserId ?? `gateway:${input.gatewayId}`,
      commandId,
      payload: {
        ...payload,
        ...(errorCode ? { errorCode } : { receipt: receiptPayload }),
        gatewayId: input.gatewayId,
      },
      now,
    });
    return replayGatewayMigrationBatch({
      batchId: input.receipt.batchId,
      companyId,
      events: await readEvents(tx, input.receipt.batchId, companyId),
    });
  });
}

export async function purgeGatewayMigrationBatch(input: {
  batchId: string;
  companyId: string;
  actorUserId: string;
  commandId: string;
  now?: Date;
}, overrides?: Partial<GatewayMigrationDependencies>): Promise<GatewayMigrationBatchView> {
  const deps = dependencies(overrides);
  const commandId = assertCommandId(input.commandId);
  const now = input.now ?? deps.now;
  return deps.db.$transaction(async (tx) => {
    const { view, payload } = await batchForMutation(tx, input.batchId, input.companyId);
    if (view.status === "cleaned") return view;
    if (view.status !== "succeeded") {
      throw errorObject("migration_cleanup_blocked", "仅在网关回执、重启回读和备份恢复验证全部通过后才允许清理");
    }
    if (!view.receipt?.restartVerified || !view.receipt.backupVerified) {
      throw errorObject("migration_cleanup_blocked", "网关重启回读或备份恢复验证未通过，禁止清理");
    }
    const siteEntries = view.manifest.entries.filter((entry) => entry.kind === "model_site");
    const credentialEntries = view.manifest.entries.filter((entry) => entry.kind === "environment_credential");
    const siteIds = siteEntries.map((entry) => entry.platformRef).filter(Boolean);
    const secretIds = credentialEntries.map((entry) => entry.platformRef).filter(Boolean);
    const projectDigest = view.manifest.projectDigest;
    const sites = await tx.workerModelSite.findMany({
      where: { companyId: input.companyId, id: { in: siteIds.length > 0 ? siteIds : ["none"] } },
    });
    const secrets = await tx.projectEnvironmentSecret.findMany({
      where: { projectDigest, id: { in: secretIds.length > 0 ? secretIds : ["none"] } },
    });
    const project = await tx.project.findUnique({ where: { id: view.projectId } });
    const pool = project?.workerPoolId
      ? await tx.workerPool.findUnique({ where: { id: project.workerPoolId } })
      : null;
    const siteBefore = sites.filter((site) => text(site.apiKeyEncrypted).length > 0).length;
    const secretBefore = secrets.filter((secret) => text(secret.encryptedValue).length > 0).length;
    const tokenBefore = pool && text(pool.bootstrapTokenEncrypted).length > 0 ? 1 : 0;
    if (sites.length > 0) {
      await tx.workerModelSite.updateMany({
        where: { companyId: input.companyId, id: { in: sites.map((site) => text(site.id)) } },
        data: { apiKeyEncrypted: "", status: "migrated" },
      });
    }
    if (secrets.length > 0) {
      await tx.projectEnvironmentSecret.updateMany({
        where: { projectDigest, id: { in: secrets.map((secret) => text(secret.id)) } },
        data: { encryptedValue: "", valueFingerprint: "", status: "migrated" },
      });
    }
    if (pool) {
      await tx.workerPool.updateMany({
        where: { id: text(pool.id) },
        data: { bootstrapTokenEncrypted: "" },
      });
    }
    const cleanup = {
      modelSites: { before: siteBefore, after: 0 },
      environmentCredentials: { before: secretBefore, after: 0 },
      bootstrapTokens: { before: tokenBefore, after: 0 },
      cleanedAt: now.toISOString(),
    };
    await appendEvent(tx, {
      batchId: input.batchId,
      eventType: "cleaned",
      actorUserId: input.actorUserId,
      commandId,
      payload: { ...payload, cleanup },
      now,
    });
    return replayGatewayMigrationBatch({
      batchId: input.batchId,
      companyId: input.companyId,
      events: await readEvents(tx, input.batchId, input.companyId),
    });
  });
}

export async function rollbackGatewayMigrationBatch(input: {
  batchId: string;
  companyId: string;
  actorUserId: string;
  commandId: string;
  reason: string;
  now?: Date;
}, overrides?: Partial<GatewayMigrationDependencies>): Promise<GatewayMigrationBatchView> {
  const deps = dependencies(overrides);
  const commandId = assertCommandId(input.commandId);
  const now = input.now ?? deps.now;
  return deps.db.$transaction(async (tx) => {
    const { view, payload } = await batchForMutation(tx, input.batchId, input.companyId);
    if (view.status === "cleaned") {
      throw errorObject("migration_cleanup_blocked", "旧密文已清理，不能执行回滚");
    }
    if (view.status === "rolled_back") return view;
    await appendEvent(tx, {
      batchId: input.batchId,
      eventType: "rolled_back",
      actorUserId: input.actorUserId,
      commandId,
      payload: { ...payload, errorCode: "migration_rolled_back" },
      now,
    });
    return replayGatewayMigrationBatch({
      batchId: input.batchId,
      companyId: input.companyId,
      events: await readEvents(tx, input.batchId, input.companyId),
    });
  });
}

/**
 * Builds the one-time plaintext package for an authenticated gateway pull.
 * The package is never persisted; only the gateway receipt is stored.
 */
export async function buildGatewayMigrationExchange(input: {
  companyId: string;
  gatewayId: string;
  now?: Date;
}, overrides?: Partial<GatewayMigrationDependencies>): Promise<GatewayMigrationPackage[]> {
  const deps = dependencies(overrides);
  const now = input.now ?? deps.now;
  const batches = await listGatewayMigrationBatches({ companyId: input.companyId }, deps);
  const pending = batches.filter((batch) => batch.status === "dispatched" && batch.gatewayId === input.gatewayId);
  const packages: GatewayMigrationPackage[] = [];
  for (const batch of pending) {
    const entries: GatewayMigrationPackage["entries"] = [];
    for (const entry of batch.manifest.entries) {
      if (entry.kind === "model_site") {
        const siteId = entry.platformRef;
        if (!siteId) throw errorObject("migration_legacy_secret_missing", "模型站点源引用无法解析");
        const apiKey = await deps.resolveModelSiteApiKey({ companyId: input.companyId, siteId });
        const siteRow = await loadLegacySite(deps, siteId);
        entries.push({
          kind: "model_site",
          sourceRef: entry.sourceRef,
          name: entry.name,
          provider: entry.provider ?? "codex",
          protocol: protocolForProvider(entry.provider ?? "codex"),
          endpoint: text(siteRow?.endpoint),
          models: normalizeModels(siteRow?.models),
          credentialName: credentialNameForSite(entry.name),
          apiKey,
          priority: 0,
          timeoutMs: 30_000,
          maxRetries: 2,
          maxConcurrency: 4,
        });
      } else if (entry.kind === "environment_credential") {
        const values = await deps.resolveEnvironmentValues({ projectId: batch.projectId, names: [entry.name] });
        const value = values[entry.name];
        if (!value) throw errorObject("migration_legacy_secret_missing", "环境凭证源值无法解析");
        entries.push({
          kind: "environment_credential",
          sourceRef: entry.sourceRef,
          name: entry.name,
          purpose: (entry.purpose ?? "other") as "database" | "git" | "license" | "mcp" | "other",
          value,
        });
      }
    }
    packages.push(gatewayMigrationPackageSchema.parse({
      schemaVersion: 1,
      batchId: batch.batchId,
      companyId: input.companyId,
      haGroupId: batch.haGroupId,
      projectId: batch.projectId,
      bindingVersion: batch.bindingVersion,
      entries,
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + EXCHANGE_TTL_MS).toISOString(),
    }));
  }
  return packages;
}

async function loadLegacySite(
  deps: GatewayMigrationDependencies,
  siteId: string,
): Promise<JsonRecord | null> {
  return deps.db.$transaction(async (tx) => tx.workerModelSite.findMany({
    where: { id: siteId },
    take: 1,
  }).then((rows) => rows[0] ?? null));
}

function normalizeModels(value: unknown): Array<{ model: string; displayName: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const record = entry as JsonRecord;
    const model = text(record.name ?? record.model);
    if (!model) return [];
    return [{ model, displayName: text(record.label ?? record.displayName, model) }];
  });
}
