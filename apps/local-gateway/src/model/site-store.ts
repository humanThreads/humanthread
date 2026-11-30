import { randomUUID } from "node:crypto";

import { z } from "zod";

import type { GatewayDatabase } from "../persistence/sqlite";
import { deriveGatewayPersistenceId } from "../persistence/gateway-id";
import type { CredentialEncryptionKey } from "../vault/crypto";
import { VaultError, type VaultStore } from "../vault/store";
import { providerProtocolSchema } from "./types";

const idSchema = z.string().regex(/^[a-f0-9]{32}$/u);
const endpointSchema = z.url().max(2_048).refine((value) => {
  const url = new URL(value);
  return (url.protocol === "https:" || url.protocol === "http:")
    && !url.username && !url.password && !url.search && !url.hash;
}, "Model site endpoint must not contain credentials, query, or fragment");
const modelSchema = z.object({
  model: z.string().trim().min(1).max(191),
  displayName: z.string().trim().min(1).max(191),
}).strict();
const commonSchema = z.object({
  siteId: idSchema,
  projectId: z.string().trim().min(1).max(191),
  expectedRevision: z.number().int().positive(),
  actorUserId: z.string().trim().min(1).max(191),
}).strict();
const siteValuesSchema = z.object({
  name: z.string().trim().min(1).max(191),
  models: z.array(modelSchema).min(1).max(1_000),
  timeoutMs: z.number().int().min(100).max(600_000),
  maxRetries: z.number().int().min(0).max(10),
  maxConcurrency: z.number().int().min(1).max(10_000),
  priority: z.number().int().nonnegative(),
}).strict();
const createSchema = siteValuesSchema.extend({
  projectId: z.string().trim().min(1).max(191),
  provider: z.string().trim().min(1).max(64),
  protocol: providerProtocolSchema,
  endpoint: endpointSchema,
  credentialName: z.string().trim().min(1).max(191).regex(/^[A-Z_][A-Z0-9_]{0,190}$/u),
  apiKey: z.string().min(1).max(1_048_576),
  actorUserId: z.string().trim().min(1).max(191),
}).strict();
const updateSchema = commonSchema.extend(siteValuesSchema.shape).strict();
const rotateSchema = commonSchema.extend({
  apiKey: z.string().min(1).max(1_048_576),
}).strict();
const enabledSchema = commonSchema.extend({
  enabled: z.boolean(),
}).strict();
const routeScopeSchema = z.object({
  companyId: z.string().trim().min(1).max(191),
  haGroupId: idSchema,
  projectId: z.string().trim().min(1).max(191),
  siteId: idSchema,
  routeId: idSchema,
  routeVersion: z.number().int().positive(),
  provider: z.string().trim().min(1).max(64),
  model: z.string().trim().min(1).max(191),
}).strict();
const probeSchema = z.object({
  siteId: idSchema,
  projectId: z.string().trim().min(1).max(191),
  configVersion: z.number().int().positive(),
  outcome: z.enum([
    "healthy", "unreachable", "authentication_failed", "rate_limited", "model_not_found", "unknown",
  ]),
  httpStatus: z.number().int().min(100).max(599).optional(),
  latencyMs: z.number().int().nonnegative(),
  errorCode: z.string().trim().min(1).max(191).optional(),
}).strict();

export interface ModelSiteRoute {
  routeId: string;
  model: string;
  displayName: string;
  priority: number;
  sameModelCompatible: boolean;
  enabled: boolean;
  routeVersion: number;
}

export interface ModelSiteProbe {
  outcome: z.infer<typeof probeSchema>["outcome"];
  httpStatus: number | null;
  latencyMs: number;
  errorCode: string | null;
  checkedAt: string;
}

export interface ModelSiteAudit {
  action: "created" | "updated" | "rotated" | "enabled" | "disabled" | "deleted" | "probe_succeeded" | "probe_failed";
  configVersion: number;
  actorUserDigest: string;
  occurredAt: string;
}

export interface ModelSiteView {
  siteId: string;
  projectId: string;
  name: string;
  provider: string;
  protocol: z.infer<typeof providerProtocolSchema>;
  endpointHost: string;
  endpoint: string;
  credentialName: string;
  credentialVersion: number;
  models: Array<{ model: string; displayName: string }>;
  routes: ModelSiteRoute[];
  timeoutMs: number;
  maxRetries: number;
  maxConcurrency: number;
  priority: number;
  status: "enabled" | "disabled" | "deleted";
  health: "healthy" | "degraded" | "unavailable" | "unknown";
  configVersion: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
  latestProbe: ModelSiteProbe | null;
  audit: ModelSiteAudit[];
}

export interface ModelSiteRouteRecord extends ModelSiteRoute {
  /** 站点表里的原始 provider 命名（codex/claude），与中继的 openai/anthropic 不同。 */
  provider: string;
  siteId: string;
  projectDigest: string;
  projectId: string;
  siteName: string;
  protocol: z.infer<typeof providerProtocolSchema>;
  upstreamBaseUrl: string;
  timeoutMs: number;
  maxRetries: number;
  maxConcurrency: number;
}

export interface ModelSiteRouteScope {
  companyId: string;
  haGroupId: string;
  projectId: string;
}

export interface ModelSiteStore {
  list(input: { projectId: string }): Promise<ModelSiteView[]>;
  get(input: { projectId: string; siteId: string }): Promise<ModelSiteView | null>;
  create(input: z.input<typeof createSchema>): Promise<ModelSiteView>;
  update(input: z.input<typeof updateSchema>): Promise<ModelSiteView>;
  rotateCredential(input: z.input<typeof rotateSchema>): Promise<ModelSiteView>;
  setEnabled(input: z.input<typeof enabledSchema>): Promise<ModelSiteView>;
  softDelete(input: typeof commonSchema extends z.ZodType ? z.input<typeof commonSchema> : never): Promise<ModelSiteView>;
  recordProbe(input: z.input<typeof probeSchema>): Promise<ModelSiteView>;
  secretForRoute(input: z.input<typeof routeScopeSchema>): Promise<{
    value: string;
    version: number;
  }>;
  listEnabledRoutes(input: ModelSiteRouteScope): Promise<ModelSiteRouteRecord[]>;
  listAllEnabledRoutes(): Promise<ModelSiteRouteRecord[]>;
}

export function createUnconfiguredModelSiteStore(): ModelSiteStore {
  const failure = async (): Promise<never> => {
    throw new ModelSiteStoreError(
      "gateway_model_site_scope_unconfigured",
      "Gateway company and HA group scope is not configured",
    );
  };
  return {
    async list() {
      return [];
    },
    async get() {
      return null;
    },
    create: failure,
    update: failure,
    rotateCredential: failure,
    setEnabled: failure,
    softDelete: failure,
    recordProbe: failure,
    secretForRoute: failure,
    async listEnabledRoutes() {
      return [];
    },
    async listAllEnabledRoutes() {
      return [];
    },
  };
}

export class ModelSiteStoreError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "ModelSiteStoreError";
  }
}

export function createSqliteModelSiteStore(input: {
  database: GatewayDatabase;
  vault: VaultStore;
  masterKey: CredentialEncryptionKey;
  scope: { companyId: string; haGroupId: string; nodeId: string };
  resolveProjectHaGroup: (projectId: string) => Promise<string | null>;
  now?: () => Date;
}): ModelSiteStore {
  const now = input.now ?? (() => new Date());
  const scopeDigest = {
    companyDigest: deriveGatewayPersistenceId("company", input.scope.companyId),
    haGroupDigest: deriveGatewayPersistenceId("ha-group", input.scope.haGroupId),
  };
  return {
    async list({ projectId }) {
      const normalizedProject = z.string().trim().min(1).max(191).parse(projectId);
      await assertBinding(input, normalizedProject);
      return readSites(input.database, {
        projectId: normalizedProject,
        projectDigest: deriveGatewayPersistenceId("project", normalizedProject),
        companyDigest: scopeDigest.companyDigest,
        haGroupDigest: scopeDigest.haGroupDigest,
      });
    },
    async listEnabledRoutes(scope) {
      const parsed = z.object({
        companyId: z.string().trim().min(1).max(191),
        haGroupId: idSchema,
        projectId: z.string().trim().min(1).max(191),
      }).strict().parse(scope);
      if (parsed.companyId !== input.scope.companyId || parsed.haGroupId !== input.scope.haGroupId) {
        throw routeScopeMismatch();
      }
      await assertBinding(input, parsed.projectId);
      return readEnabledRoutes(
        input.database,
        parsed.projectId,
        projectDigest(parsed.projectId),
        scopeDigest,
      );
    },
    async listAllEnabledRoutes() {
      const projectRows = input.database.queryAll(`
        SELECT DISTINCT project_digest FROM gateway_model_sites
        WHERE company_digest = ? AND ha_group_digest = ? AND status = 'enabled'
        ORDER BY project_digest
      `, scopeDigest.companyDigest, scopeDigest.haGroupDigest);
      return projectRows.flatMap((row) => readEnabledRoutesByDigest(
        input.database,
        String(row.project_digest),
        scopeDigest,
        String(input.database.queryOne(`
          SELECT project_ref FROM gateway_project_bindings
          WHERE company_digest = ? AND ha_group_digest = ? AND project_digest = ? AND status = 'active'
        `, scopeDigest.companyDigest, scopeDigest.haGroupDigest, String(row.project_digest))?.project_ref ?? ""),
      ));
    },
    async get({ projectId, siteId }) {
      const parsedProject = z.string().trim().min(1).max(191).parse(projectId);
      const parsedSite = idSchema.parse(siteId);
      await assertBinding(input, parsedProject);
      return readSite(input.database, parsedSite, parsedProject, projectDigest(parsedProject), scopeDigest);
    },
    async create(raw) {
      const parsed = createSchema.parse(raw);
      const projectDigestValue = projectDigest(parsed.projectId);
      await assertBinding(input, parsed.projectId);
      const endpoint = normalizeEndpoint(parsed.endpoint);
      const siteId = deriveGatewayPersistenceId("model-site", `${input.scope.companyId}\0${input.scope.haGroupId}\0${randomUUID()}`);
      const credential = await putUpstreamCredential(input, parsed, projectDigestValue);
      try {
        input.database.transaction(() => {
          const timestamp = now().toISOString();
          input.database.execute(`
            INSERT INTO gateway_model_sites (
              site_id, company_digest, ha_group_digest, project_digest, name, provider,
              protocol, endpoint_host, upstream_base_url, credential_name, credential_version,
              timeout_ms, max_retries, max_concurrency, priority, status, health,
              config_version, revision, created_at, updated_at, deleted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'enabled', 'unknown', 1, 1, ?, ?, NULL)
          `,
          siteId,
          scopeDigest.companyDigest,
          scopeDigest.haGroupDigest,
          projectDigestValue,
          parsed.name,
          parsed.provider,
          parsed.protocol,
          endpoint.host,
          endpoint.url,
          parsed.credentialName,
          credential.version,
          parsed.timeoutMs,
          parsed.maxRetries,
          parsed.maxConcurrency,
          parsed.priority,
          timestamp,
          timestamp,
          );
          insertModels(input.database, siteId, parsed.models);
          insertRoutes(input.database, {
            siteId,
            projectDigest: projectDigestValue,
            provider: parsed.provider,
            models: parsed.models,
            priority: parsed.priority,
            routeVersion: 1,
            timestamp,
          });
          audit(input.database, siteId, "created", parsed.actorUserId, 1, timestamp);
        });
      } catch (error) {
        await input.vault.revoke({
          companyId: input.scope.companyId,
          projectId: parsed.projectId,
          name: parsed.credentialName,
          version: credential.version,
        });
        throw error;
      }
      return mustReadSite(input.database, siteId, parsed.projectId, projectDigestValue, scopeDigest);
    },
    async update(raw) {
      const parsed = updateSchema.parse(raw);
      const projectDigestValue = projectDigest(parsed.projectId);
      await assertBinding(input, parsed.projectId);
      const site = mustReadSite(input.database, parsed.siteId, parsed.projectId, projectDigestValue, scopeDigest);
      if (site.revision !== parsed.expectedRevision) throw versionConflict();
      const timestamp = now().toISOString();
      input.database.transaction(() => {
        input.database.execute(`
          UPDATE gateway_model_sites SET
            name = ?, timeout_ms = ?, max_retries = ?, max_concurrency = ?, priority = ?,
            config_version = config_version + 1, revision = revision + 1, updated_at = ?
          WHERE site_id = ? AND project_digest = ? AND company_digest = ? AND ha_group_digest = ?
            AND status != 'deleted'
        `,
        parsed.name,
        parsed.timeoutMs,
        parsed.maxRetries,
        parsed.maxConcurrency,
        parsed.priority,
        timestamp,
        parsed.siteId,
        projectDigestValue,
        scopeDigest.companyDigest,
        scopeDigest.haGroupDigest,
        );
        input.database.execute("DELETE FROM gateway_model_site_models WHERE site_id = ?", parsed.siteId);
        input.database.execute("DELETE FROM gateway_model_routes WHERE site_id = ?", parsed.siteId);
        insertModels(input.database, parsed.siteId, parsed.models);
        insertRoutes(input.database, {
          siteId: parsed.siteId,
          projectDigest: projectDigestValue,
          provider: site.provider,
          models: parsed.models,
          priority: parsed.priority,
          routeVersion: site.configVersion + 1,
          timestamp,
        });
        audit(input.database, parsed.siteId, "updated", parsed.actorUserId, site.configVersion + 1, timestamp);
      });
      return mustReadSite(input.database, parsed.siteId, parsed.projectId, projectDigestValue, scopeDigest);
    },
    async rotateCredential(raw) {
      const parsed = rotateSchema.parse(raw);
      const projectDigestValue = projectDigest(parsed.projectId);
      await assertBinding(input, parsed.projectId);
      const site = mustReadSite(input.database, parsed.siteId, parsed.projectId, projectDigestValue, scopeDigest);
      if (site.revision !== parsed.expectedRevision) throw versionConflict();
      const credential = await input.vault.put({
        companyId: input.scope.companyId,
        projectId: parsed.projectId,
        name: site.credentialName,
        purpose: "other",
        plaintext: parsed.apiKey,
        expectedVersion: site.credentialVersion,
        masterKey: input.masterKey,
      });
      const timestamp = now().toISOString();
      input.database.transaction(() => {
        input.database.execute(`
          UPDATE gateway_model_sites SET
            credential_version = ?, config_version = config_version + 1,
            revision = revision + 1, health = 'unknown', updated_at = ?
          WHERE site_id = ? AND project_digest = ? AND company_digest = ? AND ha_group_digest = ?
        `,
        credential.version,
        timestamp,
        parsed.siteId,
        projectDigestValue,
        scopeDigest.companyDigest,
        scopeDigest.haGroupDigest,
        );
        input.database.execute(`
          UPDATE gateway_model_routes SET route_version = route_version + 1, updated_at = ?
          WHERE site_id = ?
        `, timestamp, parsed.siteId);
        audit(input.database, parsed.siteId, "rotated", parsed.actorUserId, site.configVersion + 1, timestamp);
      });
      return mustReadSite(input.database, parsed.siteId, parsed.projectId, projectDigestValue, scopeDigest);
    },
    async setEnabled(raw) {
      const parsed = enabledSchema.parse(raw);
      return mutateStatus(input, parsed, scopeDigest, parsed.enabled ? "enabled" : "disabled", () => now());
    },
    async softDelete(raw) {
      const parsed = commonSchema.parse(raw);
      return mutateStatus(input, parsed, scopeDigest, "deleted", () => now());
    },
    async recordProbe(raw) {
      const parsed = probeSchema.parse(raw);
      const projectDigestValue = projectDigest(parsed.projectId);
      await assertBinding(input, parsed.projectId);
      const site = mustReadSite(input.database, parsed.siteId, parsed.projectId, projectDigestValue, scopeDigest);
      if (site.configVersion !== parsed.configVersion) throw versionConflict();
      const checkedAt = now().toISOString();
      const health = parsed.outcome === "healthy" ? "healthy"
        : parsed.outcome === "rate_limited" ? "degraded" : "unavailable";
      input.database.transaction(() => {
        input.database.execute(`
          INSERT INTO gateway_model_site_probes (
            probe_id, site_id, config_version, outcome, http_status, latency_ms, error_code, checked_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `,
        deriveGatewayPersistenceId("model-site-probe", randomUUID()),
        parsed.siteId,
        parsed.configVersion,
        parsed.outcome,
        parsed.httpStatus ?? null,
        parsed.latencyMs,
        parsed.errorCode ?? null,
        checkedAt,
        );
        input.database.execute(
          "UPDATE gateway_model_sites SET health = ?, updated_at = ? WHERE site_id = ?",
          health,
          checkedAt,
          parsed.siteId,
        );
        audit(
          input.database,
          parsed.siteId,
          parsed.outcome === "healthy" ? "probe_succeeded" : "probe_failed",
          "model-site-prober",
          site.configVersion,
          checkedAt,
        );
      });
      return mustReadSite(input.database, parsed.siteId, parsed.projectId, projectDigestValue, scopeDigest);
    },
    async secretForRoute(raw) {
      const parsed = routeScopeSchema.parse(raw);
      if (parsed.companyId !== input.scope.companyId || parsed.haGroupId !== input.scope.haGroupId) {
        throw routeScopeMismatch();
      }
      const site = input.database.queryOne(`
        SELECT s.project_digest, s.credential_name, s.credential_version, s.status,
          s.provider, s.config_version, r.route_version, r.enabled
        FROM gateway_model_sites s
        JOIN gateway_model_routes r ON r.site_id = s.site_id
        WHERE s.site_id = ? AND r.route_id = ? AND s.company_digest = ? AND s.ha_group_digest = ?
          AND s.project_digest = ? AND r.project_digest = ? AND s.provider = r.provider
          AND r.provider = ? AND r.model = ?
      `,
      parsed.siteId,
      parsed.routeId,
      scopeDigest.companyDigest,
      scopeDigest.haGroupDigest,
      projectDigest(parsed.projectId),
      projectDigest(parsed.projectId),
      parsed.provider,
      parsed.model,
      );
      if (!site || String(site.status) !== "enabled" || Number(site.enabled) !== 1
        || Number(site.route_version) <= 0) {
        throw routeScopeMismatch();
      }
      const credentialVersion = Number(site.credential_version);
      if (Number(site.route_version) > Number(site.config_version)
        || !routeVersionMatches(Number(site.route_version), parsed.routeVersion, Number(site.config_version))) {
        throw routeScopeMismatch();
      }
      const secret = await input.vault.readLatest({
        companyId: input.scope.companyId,
        projectId: parsed.projectId,
        name: String(site.credential_name),
        masterKey: input.masterKey,
      });
      if (!secret || secret.version !== credentialVersion) {
        throw new ModelSiteStoreError("model_site_credential_unavailable", "Model site credential is unavailable");
      }
      return { value: secret.value, version: secret.version };
    },
  };
}

async function mutateStatus(
  input: Parameters<typeof createSqliteModelSiteStore>[0],
  parsed: z.infer<typeof commonSchema>,
  scopeDigest: { companyDigest: string; haGroupDigest: string },
  status: "enabled" | "disabled" | "deleted",
  clock: () => Date,
): Promise<ModelSiteView> {
  const projectDigestValue = projectDigest(parsed.projectId);
  await assertBinding(input, parsed.projectId);
  const site = mustReadSite(input.database, parsed.siteId, parsed.projectId, projectDigestValue, scopeDigest);
  if (site.revision !== parsed.expectedRevision) throw versionConflict();
  const timestamp = clock().toISOString();
  input.database.transaction(() => {
    input.database.execute(`
      UPDATE gateway_model_sites SET status = ?, config_version = config_version + 1,
        revision = revision + 1, updated_at = ?, deleted_at = ?
      WHERE site_id = ? AND project_digest = ? AND company_digest = ? AND ha_group_digest = ?
    `,
    status,
    timestamp,
    status === "deleted" ? timestamp : null,
    parsed.siteId,
    projectDigestValue,
    scopeDigest.companyDigest,
    scopeDigest.haGroupDigest,
    );
    input.database.execute(`
      UPDATE gateway_model_routes SET enabled = ?, route_version = route_version + 1, updated_at = ?
      WHERE site_id = ?
    `, status === "enabled" ? 1 : 0, timestamp, parsed.siteId);
    audit(input.database, parsed.siteId, status === "deleted" ? "deleted" : status, parsed.actorUserId, site.configVersion + 1, timestamp);
  });
  return mustReadSite(
    input.database,
    parsed.siteId,
    parsed.projectId,
    projectDigestValue,
    scopeDigest,
    status === "deleted",
  );
}

async function assertBinding(
  input: Parameters<typeof createSqliteModelSiteStore>[0],
  projectId: string,
): Promise<void> {
  const boundHaGroup = await input.resolveProjectHaGroup(projectId);
  if (!boundHaGroup) throw new ModelSiteStoreError("model_site_project_not_bound", "Project has no active gateway binding");
  if (boundHaGroup !== input.scope.haGroupId) {
    throw new ModelSiteStoreError("model_site_project_binding_mismatch", "Project is bound to another HA group");
  }
}

/**
 * 创建站点时凭证变量名可能已被一次失败/已删除的站点占用。Vault 是版本化的：
 * 只要没有仍在使用该变量名的活动站点，就把它当作同一条凭证的新版本写入；
 * 有活动站点引用时拒绝，避免静默改掉别的站点正在用的上游密钥。
 */
async function putUpstreamCredential(
  input: Parameters<typeof createSqliteModelSiteStore>[0],
  parsed: z.infer<typeof createSchema>,
  projectDigestValue: string,
): Promise<{ version: number }> {
  const putInput = {
    companyId: input.scope.companyId,
    projectId: parsed.projectId,
    name: parsed.credentialName,
    purpose: "other" as const,
    plaintext: parsed.apiKey,
    masterKey: input.masterKey,
  };
  try {
    return await input.vault.put({ ...putInput, expectedVersion: null });
  } catch (error) {
    if (!(error instanceof VaultError) || error.code !== "credential_version_conflict") throw error;
    const inUse = input.database.queryAll(`
      SELECT site_id FROM gateway_model_sites
      WHERE credential_name = ? AND project_digest = ? AND status != 'deleted'
      LIMIT 1
    `, parsed.credentialName, projectDigestValue);
    if (inUse.length > 0) {
      throw new ModelSiteStoreError(
        "model_site_credential_in_use",
        "Credential name is already used by another active site",
      );
    }
    const existing = await input.vault.readMetadata({
      companyId: input.scope.companyId,
      projectId: parsed.projectId,
      name: parsed.credentialName,
    });
    if (!existing) throw error;
    return await input.vault.put({ ...putInput, expectedVersion: existing.version });
  }
}

function readSites(
  database: GatewayDatabase,
  scope: { projectId: string; projectDigest: string; companyDigest: string; haGroupDigest: string },
): ModelSiteView[] {
  const rows = database.queryAll(`
    SELECT site_id FROM gateway_model_sites
    WHERE project_digest = ? AND company_digest = ? AND ha_group_digest = ? AND status != 'deleted'
    ORDER BY priority DESC, name ASC, site_id ASC
  `, scope.projectDigest, scope.companyDigest, scope.haGroupDigest);
  return rows.map((row) => mustReadSite(database, String(row.site_id), scope.projectId, scope.projectDigest, scope));
}

function readEnabledRoutes(
  database: GatewayDatabase,
  projectId: string,
  projectDigestValue: string,
  scope: { companyDigest: string; haGroupDigest: string },
): ModelSiteRouteRecord[] {
  return readEnabledRoutesByDigest(database, projectDigestValue, scope, projectId);
}

function readEnabledRoutesByDigest(
  database: GatewayDatabase,
  projectDigestValue: string,
  scope: { companyDigest: string; haGroupDigest: string },
  projectId: string,
): ModelSiteRouteRecord[] {
  return database.queryAll(`
    SELECT s.site_id, s.name AS site_name, s.protocol, s.upstream_base_url, s.provider,
      s.timeout_ms, s.max_retries, s.max_concurrency,
      m.display_name, r.route_id, r.model, r.priority, r.same_model_compatible,
      r.route_version
    FROM gateway_model_sites s
    JOIN gateway_model_routes r ON r.site_id = s.site_id
    JOIN gateway_model_site_models m ON m.site_id = s.site_id AND m.model = r.model
    WHERE s.project_digest = ? AND s.company_digest = ? AND s.ha_group_digest = ?
      AND s.status = 'enabled' AND r.enabled = 1 AND m.enabled = 1
    ORDER BY r.priority DESC, s.priority DESC, s.name ASC, r.model ASC, r.route_id ASC
  `, projectDigestValue, scope.companyDigest, scope.haGroupDigest).map((row) => ({
    projectId,
    projectDigest: projectDigestValue,
    provider: String(row.provider),
    siteName: String(row.site_name),
    siteId: String(row.site_id),
    routeId: String(row.route_id),
    model: String(row.model),
    displayName: String(row.display_name),
    priority: Number(row.priority),
    sameModelCompatible: Number(row.same_model_compatible) === 1,
    enabled: true,
    routeVersion: Number(row.route_version),
    protocol: providerProtocolSchema.parse(String(row.protocol)),
    upstreamBaseUrl: String(row.upstream_base_url),
    timeoutMs: Number(row.timeout_ms),
    maxRetries: Number(row.max_retries),
    maxConcurrency: Number(row.max_concurrency),
  }));
}

function readSite(
  database: GatewayDatabase,
  siteId: string,
  projectId: string,
  projectDigestValue: string,
  scope: { companyDigest: string; haGroupDigest: string },
  includeDeleted = false,
): ModelSiteView | null {
  const site = database.queryOne(`
    SELECT site_id, name, provider, protocol, endpoint_host, upstream_base_url, credential_name,
      credential_version, timeout_ms, max_retries, max_concurrency, priority,
      status, health, config_version, revision, created_at, updated_at
    FROM gateway_model_sites
    WHERE site_id = ? AND project_digest = ? AND company_digest = ? AND ha_group_digest = ?
      ${includeDeleted ? "" : "AND status != 'deleted'"}
  `, siteId, projectDigestValue, scope.companyDigest, scope.haGroupDigest);
  if (!site) return null;
  const models = database.queryAll(`
    SELECT model, display_name FROM gateway_model_site_models
    WHERE site_id = ? AND enabled = 1 ORDER BY model ASC
  `, siteId).map((row) => ({ model: String(row.model), displayName: String(row.display_name) }));
  const routes = database.queryAll(`
    SELECT route_id, model, priority, same_model_compatible, enabled, route_version
    FROM gateway_model_routes WHERE site_id = ? ORDER BY priority DESC, model ASC
  `, siteId).map((row) => ({
    routeId: String(row.route_id),
    model: String(row.model),
    displayName: models.find((model) => model.model === String(row.model))?.displayName ?? String(row.model),
    priority: Number(row.priority),
    sameModelCompatible: Number(row.same_model_compatible) === 1,
    enabled: Number(row.enabled) === 1,
    routeVersion: Number(row.route_version),
  }));
  const probe = database.queryOne(`
    SELECT outcome, http_status, latency_ms, error_code, checked_at
    FROM gateway_model_site_probes WHERE site_id = ? ORDER BY checked_at DESC LIMIT 1
  `, siteId);
  const auditRows = database.queryAll(`
    SELECT action, config_version, actor_user_digest, occurred_at
    FROM gateway_model_site_audit WHERE site_id = ?
    ORDER BY occurred_at DESC, audit_id DESC LIMIT 20
  `, siteId);
  return {
    siteId,
    projectId,
    name: String(site.name),
    provider: String(site.provider),
    protocol: providerProtocolSchema.parse(String(site.protocol)),
    endpointHost: String(site.endpoint_host),
    endpoint: String(site.upstream_base_url),
    credentialName: String(site.credential_name),
    credentialVersion: Number(site.credential_version),
    models,
    routes,
    timeoutMs: Number(site.timeout_ms),
    maxRetries: Number(site.max_retries),
    maxConcurrency: Number(site.max_concurrency),
    priority: Number(site.priority),
    status: String(site.status) as ModelSiteView["status"],
    health: String(site.health) as ModelSiteView["health"],
    configVersion: Number(site.config_version),
    revision: Number(site.revision),
    createdAt: String(site.created_at),
    updatedAt: String(site.updated_at),
    latestProbe: probe ? {
      outcome: String(probe.outcome) as ModelSiteProbe["outcome"],
      httpStatus: probe.http_status === null ? null : Number(probe.http_status),
      latencyMs: Number(probe.latency_ms),
      errorCode: probe.error_code === null ? null : String(probe.error_code),
      checkedAt: String(probe.checked_at),
    } : null,
    audit: auditRows.map((entry) => ({
      action: String(entry.action) as ModelSiteAudit["action"],
      configVersion: Number(entry.config_version),
      actorUserDigest: String(entry.actor_user_digest),
      occurredAt: String(entry.occurred_at),
    })),
  };
}

function mustReadSite(
  database: GatewayDatabase,
  siteId: string,
  projectId: string,
  projectDigestValue: string,
  scope: { companyDigest: string; haGroupDigest: string },
  includeDeleted = false,
): ModelSiteView {
  const site = readSite(database, siteId, projectId, projectDigestValue, scope, includeDeleted);
  if (!site) throw new ModelSiteStoreError("model_site_not_found", "Model site was not found");
  return site;
}

function insertModels(
  database: GatewayDatabase,
  siteId: string,
  models: readonly { model: string; displayName: string }[],
): void {
  const unique = [...new Map(models.map((model) => [model.model, model])).values()];
  for (const model of unique) {
    database.execute(`
      INSERT INTO gateway_model_site_models (
        site_id, model, display_name, input_price_micro_usd_per_million_tokens,
        output_price_micro_usd_per_million_tokens, enabled
      ) VALUES (?, ?, ?, 1, 1, 1)
    `, siteId, model.model, model.displayName);
  }
}

function insertRoutes(
  database: GatewayDatabase,
  input: {
    siteId: string;
    projectDigest: string;
    provider: string;
    models: readonly { model: string }[];
    priority: number;
    routeVersion: number;
    timestamp: string;
  },
): void {
  const unique = [...new Set(input.models.map((model) => model.model))];
  for (const model of unique) {
    database.execute(`
      INSERT INTO gateway_model_routes (
        route_id, site_id, project_digest, provider, model, priority,
        same_model_compatible, enabled, route_version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)
    `,
    deriveGatewayPersistenceId("model-route", `${input.siteId}\0${input.provider}\0${model}`),
    input.siteId,
    input.projectDigest,
    input.provider,
    model,
    input.priority,
    input.routeVersion,
    input.timestamp,
    input.timestamp,
    );
  }
}

function audit(
  database: GatewayDatabase,
  siteId: string,
  action: string,
  actor: string,
  configVersion: number,
  occurredAt: string,
): void {
  database.execute(`
    INSERT INTO gateway_model_site_audit (
      audit_id, site_id, action, actor_user_digest, config_version, occurred_at
    ) VALUES (?, ?, ?, ?, ?, ?)
  `,
  deriveGatewayPersistenceId("model-site-audit", randomUUID()),
  siteId,
  action,
  deriveGatewayPersistenceId("user", actor),
  configVersion,
  occurredAt,
  );
}

function normalizeEndpoint(value: string): { host: string; url: string } {
  const endpoint = endpointSchema.parse(value);
  const url = new URL(endpoint);
  return {
    host: url.host,
    url: `${url.origin}${url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`}`,
  };
}

function projectDigest(projectId: string): string {
  return deriveGatewayPersistenceId("project", projectId);
}

function routeVersionMatches(routeVersion: number, requested: number, _configVersion: number): boolean {
  return requested === routeVersion;
}

function versionConflict(): ModelSiteStoreError {
  return new ModelSiteStoreError("model_site_version_conflict", "Model site changed since it was loaded");
}

function routeScopeMismatch(): ModelSiteStoreError {
  return new ModelSiteStoreError("model_route_scope_mismatch", "Model route scope does not match the task key");
}
