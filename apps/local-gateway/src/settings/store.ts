import { createHash } from "node:crypto";

import type { GatewayWorkerRuntimeConfig } from "../config";
import type { GatewayDatabase } from "../persistence/sqlite";
import type { SelectedWorkerImageVersion } from "../version/worker-image-catalog";

const SETTINGS_META_KEY = "management.settings";
const SETTINGS_RESTART_REQUIRED_META_KEY = "management.restartRequired";
const AUDIT_LIMIT = 100;

export interface GatewaySettingsView {
  version: number;
  updatedAt: string | null;
  restartRequired: boolean;
  source: "persisted" | "environment" | "unconfigured";
  runtimeSource: "persisted" | "environment" | "unconfigured";
  workerRuntime: GatewayWorkerRuntimeConfig | null;
  workerImageVersion: SelectedWorkerImageVersion | null;
  modelAliases: readonly string[];
  concurrency: {
    residentSlots: number;
    elasticLimit: number;
  };
}

export interface SaveGatewaySettingsInput {
  expectedVersion: number;
  workerRuntime: GatewayWorkerRuntimeConfig;
  modelAliases: readonly string[];
  residentSlots: number;
  elasticLimit: number;
  actor: {
    userId: string;
    companyId: string;
    haGroupId: string;
  };
  now?: Date;
}

export interface SelectWorkerImageVersionInput {
  expectedVersion: number;
  workerImageVersion: SelectedWorkerImageVersion;
  runtimeSource?: "persisted" | "environment";
  actor: SaveGatewaySettingsInput["actor"];
  now?: Date;
}

export interface GatewaySettingsAuditEntry {
  id: string;
  actorUserIdDigest: string;
  version: number;
  changedFields: readonly string[];
  occurredAt: string;
}

export interface GatewaySettingsStore {
  read(input: {
    fallback: {
      workerRuntime: GatewayWorkerRuntimeConfig | null;
      modelAliases: readonly string[];
      residentSlots: number;
      elasticLimit: number;
    };
  }): GatewaySettingsView;
  save(input: SaveGatewaySettingsInput, workerImageVersion?: SelectedWorkerImageVersion | null): GatewaySettingsView;
  selectWorkerImageVersion(input: SelectWorkerImageVersionInput): GatewaySettingsView;
  workerImageHistory(): readonly (SelectedWorkerImageVersion & { settingsVersion: number; occurredAt: string })[];
  acknowledgeRestart(): void;
  audit(limit?: number): readonly GatewaySettingsAuditEntry[];
}

export function createSqliteGatewaySettingsStore(database: GatewayDatabase): GatewaySettingsStore {
  return {
    read({ fallback }) {
      const persisted = readPersisted(database);
      if (!persisted) {
        return {
          version: 0,
          updatedAt: null,
          restartRequired: false,
          source: fallback.workerRuntime ? "environment" : "unconfigured",
          runtimeSource: fallback.workerRuntime ? "environment" : "unconfigured",
          workerRuntime: cloneRuntime(fallback.workerRuntime),
          workerImageVersion: null,
          modelAliases: [...fallback.modelAliases],
          concurrency: {
            residentSlots: fallback.residentSlots,
            elasticLimit: fallback.elasticLimit,
          },
        };
      }
      return {
        ...persisted,
        restartRequired: database.getMeta(SETTINGS_RESTART_REQUIRED_META_KEY) === "true",
      };
    },
    save(input, workerImageVersion = null) {
      validateSaveInput(input);
      const current = readPersisted(database);
      const currentVersion = current?.version ?? 0;
      if (input.expectedVersion !== currentVersion) {
        throw settingsError(
          "gateway_settings_version_conflict",
          `Gateway settings version ${input.expectedVersion} does not match ${currentVersion}`,
        );
      }
      const now = input.now ?? new Date();
      const occurredAt = now.toISOString();
      const version = currentVersion + 1;
      const changedFields = changedSettingsFields(current, input, workerImageVersion);
      const view: GatewaySettingsView = {
        version,
        updatedAt: occurredAt,
        restartRequired: true,
        source: "persisted",
        runtimeSource: "persisted",
        workerRuntime: cloneRuntime(input.workerRuntime),
        workerImageVersion: workerImageVersion ? { ...workerImageVersion } : null,
        modelAliases: [...input.modelAliases],
        concurrency: {
          residentSlots: input.residentSlots,
          elasticLimit: input.elasticLimit,
        },
      };
      const auditId = digest([
        "gateway-settings",
        String(version),
        input.actor.userId,
        input.actor.companyId,
        input.actor.haGroupId,
        occurredAt,
      ].join("\0"));
      database.transaction(() => {
        database.setMeta(SETTINGS_META_KEY, JSON.stringify({
          version,
          updatedAt: occurredAt,
          source: "persisted",
          workerRuntime: view.workerRuntime,
          workerImageVersion: view.workerImageVersion,
          modelAliases: view.modelAliases,
          concurrency: view.concurrency,
        }));
        database.setMeta(SETTINGS_RESTART_REQUIRED_META_KEY, "true");
        database.execute(`
          INSERT INTO gateway_management_settings_audit (
            audit_id, actor_user_digest, company_digest, ha_group_digest,
            settings_version, changed_fields_json, occurred_at, worker_image_version_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `,
        auditId,
        digest(["actor-user", input.actor.userId].join("\0")),
        digest(["company", input.actor.companyId].join("\0")),
        digest(["ha-group", input.actor.haGroupId].join("\0")),
        version,
        JSON.stringify(changedFields),
        occurredAt,
        view.workerImageVersion ? JSON.stringify(view.workerImageVersion) : null);
      });
      return view;
    },
    selectWorkerImageVersion(input) {
      const current = readPersisted(database);
      if (!current) {
        throw settingsError("gateway_settings_runtime_required", "Gateway Worker runtime must be configured first");
      }
      if (input.expectedVersion !== current.version) {
        throw settingsError(
          "gateway_settings_version_conflict",
          `Gateway settings version ${input.expectedVersion} does not match ${current.version}`,
        );
      }
      if (!/^[a-f0-9]{32}$/u.test(input.workerImageVersion.versionId)
        || !/^sha256:[a-f0-9]{64}$/u.test(input.workerImageVersion.digest)
        || input.workerImageVersion.imageReference !== `${input.workerImageVersion.repository}@${input.workerImageVersion.digest}`) {
        throw settingsError("gateway_settings_worker_image_invalid", "Gateway Worker image version is invalid");
      }
      if (JSON.stringify(current.workerImageVersion) === JSON.stringify(input.workerImageVersion)) {
        return {
          ...current,
          restartRequired: database.getMeta(SETTINGS_RESTART_REQUIRED_META_KEY) === "true",
        };
      }
      const now = input.now ?? new Date();
      const occurredAt = now.toISOString();
      const version = current.version + 1;
      const view: GatewaySettingsView = {
        ...current,
        version,
        updatedAt: occurredAt,
        restartRequired: current.restartRequired,
        runtimeSource: input.runtimeSource ?? current.runtimeSource,
        workerImageVersion: { ...input.workerImageVersion },
      };
      const auditId = digest([
        "gateway-settings",
        String(version),
        input.actor.userId,
        input.actor.companyId,
        input.actor.haGroupId,
        occurredAt,
      ].join("\0"));
      database.transaction(() => {
        database.setMeta(SETTINGS_META_KEY, JSON.stringify({
          version,
          updatedAt: occurredAt,
          source: "persisted",
          runtimeSource: view.runtimeSource,
          workerRuntime: view.workerRuntime,
          workerImageVersion: view.workerImageVersion,
          modelAliases: view.modelAliases,
          concurrency: view.concurrency,
        }));
        if (current.restartRequired) database.setMeta(SETTINGS_RESTART_REQUIRED_META_KEY, "true");
        database.execute(`
          INSERT INTO gateway_management_settings_audit (
            audit_id, actor_user_digest, company_digest, ha_group_digest,
            settings_version, changed_fields_json, occurred_at, worker_image_version_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `,
        auditId,
        digest(["actor-user", input.actor.userId].join("\0")),
        digest(["company", input.actor.companyId].join("\0")),
        digest(["ha-group", input.actor.haGroupId].join("\0")),
        version,
        JSON.stringify(["workerImageVersion"]),
        occurredAt,
        JSON.stringify(view.workerImageVersion));
      });
      return view;
    },
    workerImageHistory() {
      return database.queryAll(`
        SELECT settings_version, worker_image_version_json, occurred_at
        FROM gateway_management_settings_audit
        ORDER BY settings_version DESC
        LIMIT ?
      `, AUDIT_LIMIT).flatMap((row) => {
        const version = parseSelectedWorkerImageVersion(row.worker_image_version_json);
        if (!version) return [];
        return [{
          ...version,
          settingsVersion: Number(row.settings_version),
          occurredAt: String(row.occurred_at),
        }];
      });
    },
    acknowledgeRestart() {
      database.setMeta(SETTINGS_RESTART_REQUIRED_META_KEY, "false");
    },
    audit(limit = 20) {
      if (!Number.isInteger(limit) || limit < 1 || limit > AUDIT_LIMIT) {
        throw settingsError("gateway_settings_audit_limit_invalid", "Gateway settings audit limit is invalid");
      }
      return database.queryAll(`
        SELECT audit_id, actor_user_digest, settings_version, changed_fields_json, occurred_at
        FROM gateway_management_settings_audit
        ORDER BY settings_version DESC
        LIMIT ?
      `, limit).map((row) => ({
        id: String(row.audit_id),
        actorUserIdDigest: String(row.actor_user_digest),
        version: Number(row.settings_version),
        changedFields: parseStringArray(row.changed_fields_json),
        occurredAt: String(row.occurred_at),
      }));
    },
  };
}

function readPersisted(database: GatewayDatabase): GatewaySettingsView | null {
  const encoded = database.getMeta(SETTINGS_META_KEY);
  if (!encoded) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(encoded);
  } catch {
    throw settingsError("gateway_settings_corrupt", "Gateway settings are not valid JSON");
  }
  const value = record(parsed, "gateway_settings_corrupt");
  const workerRuntime = parseRuntime(value.workerRuntime);
  const workerImageVersion = parseSelectedWorkerImageVersion(value.workerImageVersion);
  const modelAliases = stringArray(value.modelAliases, "gateway_settings_corrupt");
  const concurrency = record(value.concurrency, "gateway_settings_corrupt");
  const version = integer(value.version, 1, Number.MAX_SAFE_INTEGER);
  const updatedAt = date(value.updatedAt);
  return {
    version,
    updatedAt,
    restartRequired: false,
    source: "persisted",
    runtimeSource: value.runtimeSource === "environment" || value.runtimeSource === "unconfigured"
      ? value.runtimeSource
      : "persisted",
    workerRuntime,
    workerImageVersion,
    modelAliases,
    concurrency: {
      residentSlots: integer(concurrency.residentSlots, 1, 1_024),
      elasticLimit: integer(concurrency.elasticLimit, 0, 1_024),
    },
  };
}

function validateSaveInput(input: SaveGatewaySettingsInput): void {
  integer(input.expectedVersion, 0, Number.MAX_SAFE_INTEGER);
  integer(input.residentSlots, 1, 1_024);
  integer(input.elasticLimit, 0, 1_024);
  if (input.residentSlots + input.elasticLimit > 1_024) {
    throw settingsError("gateway_settings_capacity_invalid", "Gateway Worker capacity exceeds 1024 slots");
  }
  validateRuntime(input.workerRuntime);
  if (input.modelAliases.length > 200 || input.modelAliases.some((alias) => (
    !/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(alias)
  )) || new Set(input.modelAliases).size !== input.modelAliases.length) {
    throw settingsError("gateway_settings_model_alias_invalid", "Gateway model aliases are invalid");
  }
  if (!input.actor.userId.trim() || !input.actor.companyId.trim() || !input.actor.haGroupId.trim()) {
    throw settingsError("gateway_settings_actor_invalid", "Gateway settings actor scope is invalid");
  }
}

function validateRuntime(runtime: GatewayWorkerRuntimeConfig): void {
  if (!runtime.image.match(/^[^\s]+@sha256:[a-f0-9]{64}$/u)) {
    throw settingsError("gateway_settings_image_invalid", "Gateway Worker image must use an immutable digest");
  }
  if (!runtime.dataRoot.startsWith("/")) {
    throw settingsError("gateway_settings_data_root_invalid", "Gateway Worker data root must be absolute");
  }
  if (runtime.kind === "docker") {
    if (!runtime.dataVolume.trim() || !httpEndpoint(runtime.gatewayEndpoint)) {
      throw settingsError("gateway_settings_docker_invalid", "Docker Worker runtime is invalid");
    }
    return;
  }
  for (const name of [runtime.namespace, runtime.dataClaim, runtime.imagePullSecret]) {
    if (name !== null && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(name)) {
      throw settingsError("gateway_settings_kubernetes_name_invalid", "Kubernetes Worker runtime name is invalid");
    }
  }
  if (!httpEndpoint(runtime.gatewayEndpoint)) {
    throw settingsError("gateway_settings_endpoint_invalid", "Gateway Worker endpoint is invalid");
  }
}

function changedSettingsFields(
  current: GatewaySettingsView | null,
  input: SaveGatewaySettingsInput,
  workerImageVersion: SelectedWorkerImageVersion | null,
): string[] {
  const changed: string[] = [];
  if (JSON.stringify(current?.workerRuntime ?? null) !== JSON.stringify(input.workerRuntime)) {
    changed.push("workerRuntime");
  }
  if (JSON.stringify(current?.modelAliases ?? []) !== JSON.stringify(input.modelAliases)) {
    changed.push("modelAliases");
  }
  if (current?.concurrency.residentSlots !== input.residentSlots) changed.push("residentSlots");
  if (current?.concurrency.elasticLimit !== input.elasticLimit) changed.push("elasticLimit");
  if (JSON.stringify(current?.workerImageVersion ?? null) !== JSON.stringify(workerImageVersion)) {
    changed.push("workerImageVersion");
  }
  return changed;
}

function parseSelectedWorkerImageVersion(value: unknown): SelectedWorkerImageVersion | null {
  if (value === undefined || value === null) return null;
  let decoded = value;
  if (typeof value === "string") {
    try {
      decoded = JSON.parse(value);
    } catch {
      throw settingsError("gateway_settings_corrupt", "Gateway Worker image version is not valid JSON");
    }
  }
  const entry = record(decoded, "gateway_settings_corrupt");
  const parsed = {
    versionId: text(entry.versionId, "gateway_settings_corrupt"),
    sourceId: text(entry.sourceId, "gateway_settings_corrupt"),
    sourceName: text(entry.sourceName, "gateway_settings_corrupt"),
    versionTag: text(entry.versionTag, "gateway_settings_corrupt"),
    repository: text(entry.repository, "gateway_settings_corrupt"),
    digest: text(entry.digest, "gateway_settings_corrupt"),
    imageReference: text(entry.imageReference, "gateway_settings_corrupt"),
  };
  if (!/^[a-f0-9]{32}$/u.test(parsed.versionId)
    || !/^[a-f0-9]{32}$/u.test(parsed.sourceId)
    || !/^sha256:[a-f0-9]{64}$/u.test(parsed.digest)
    || parsed.imageReference !== `${parsed.repository}@${parsed.digest}`) {
    throw settingsError("gateway_settings_corrupt", "Gateway Worker image version is invalid");
  }
  return parsed;
}

function cloneRuntime(runtime: GatewayWorkerRuntimeConfig | null): GatewayWorkerRuntimeConfig | null {
  return runtime ? { ...runtime } : null;
}

function parseRuntime(value: unknown): GatewayWorkerRuntimeConfig {
  const runtime = record(value, "gateway_settings_corrupt");
  if (runtime.kind === "docker") {
    return {
      kind: "docker",
      image: text(runtime.image, "gateway_settings_corrupt"),
      dataRoot: text(runtime.dataRoot, "gateway_settings_corrupt"),
      dataVolume: text(runtime.dataVolume, "gateway_settings_corrupt"),
      gatewayEndpoint: text(runtime.gatewayEndpoint, "gateway_settings_corrupt"),
    };
  }
  if (runtime.kind === "kubernetes") {
    return {
      kind: "kubernetes",
      image: text(runtime.image, "gateway_settings_corrupt"),
      dataRoot: text(runtime.dataRoot, "gateway_settings_corrupt"),
      namespace: text(runtime.namespace, "gateway_settings_corrupt"),
      dataClaim: text(runtime.dataClaim, "gateway_settings_corrupt"),
      imagePullSecret: runtime.imagePullSecret === null
        ? null
        : text(runtime.imagePullSecret, "gateway_settings_corrupt"),
      // 旧配置没有这个字段：缺省按 null 处理（不挂 /logs），不视为损坏。
      logsClaim: runtime.logsClaim === null || runtime.logsClaim === undefined
        ? null
        : text(runtime.logsClaim, "gateway_settings_corrupt"),
      gatewayEndpoint: text(runtime.gatewayEndpoint, "gateway_settings_corrupt"),
    };
  }
  throw settingsError("gateway_settings_corrupt", "Gateway Worker runtime kind is invalid");
}

function parseStringArray(value: unknown): string[] {
  if (typeof value !== "string") throw settingsError("gateway_settings_corrupt", "Gateway audit fields are invalid");
  try {
    return stringArray(JSON.parse(value), "gateway_settings_corrupt");
  } catch {
    throw settingsError("gateway_settings_corrupt", "Gateway audit fields are invalid");
  }
}

function stringArray(value: unknown, code: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw settingsError(code, "Expected a string array");
  return value as string[];
}

function record(value: unknown, code: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw settingsError(code, "Expected an object");
  return value as Record<string, unknown>;
}

function text(value: unknown, code: string): string {
  if (typeof value !== "string" || !value.trim()) throw settingsError(code, "Expected non-empty text");
  return value;
}

function date(value: unknown): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw settingsError("gateway_settings_corrupt", "Gateway settings timestamp is invalid");
  }
  return new Date(value).toISOString();
}

function integer(value: unknown, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum) {
    throw settingsError("gateway_settings_corrupt", "Gateway settings integer is invalid");
  }
  return Number(value);
}

function httpEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:")
      && !url.username
      && !url.password
      && !url.search
      && !url.hash;
  } catch {
    return false;
  }
}

function digest(value: string): string {
  return createHash("md5").update(value).digest("hex");
}

function settingsError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}
