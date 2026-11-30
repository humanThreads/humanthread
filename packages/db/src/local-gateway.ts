import { createHash, randomBytes } from "node:crypto";

import {
  gatewayEventSchema,
  gatewayCredentialRequirementSchema,
  gatewayTaskIntentSchema,
  gatewayUsageEventSchema,
  parsePublishedLoopGraph,
  type GatewayEvent,
  type GatewayCredentialRequirement,
  type GatewayTaskIntent,
  type GatewayUsageEvent,
} from "@humanthread/shared";

import { derivedPersistenceId } from "./bounded-id";
import { prisma } from "./prisma";
import { isPrismaUniqueConstraintError } from "./prisma-errors";

type JsonRecord = Record<string, unknown>;

const NODE_HEARTBEAT_STALE_MS = 90_000;

function mapGatewayGroup(group: JsonRecord, nodes: JsonRecord[], now?: Date): GatewayGroupView {
  const mappedNodes = nodes.map((node) => {
    const lastSeenAt = node.lastSeenAt instanceof Date ? node.lastSeenAt : null;
    const status = node.status === "online"
      && now
      && (!lastSeenAt || now.getTime() - lastSeenAt.getTime() > NODE_HEARTBEAT_STALE_MS)
      ? "offline"
      : node.status as GatewayNodeView["status"];
    return {
      id: String(node.id),
      deviceId: String(node.installationRef),
      fingerprint: String(node.fingerprint),
      endpoint: typeof node.endpoint === "string" ? node.endpoint : null,
      role: node.role as GatewayNodeView["role"],
      epoch: Number(node.epoch),
      status,
      lastSeenAt: lastSeenAt?.toISOString() ?? null,
      agentVersion: typeof node.agentVersion === "string" ? node.agentVersion : null,
      imageDigest: typeof node.imageDigest === "string" ? node.imageDigest : null,
    };
  });
  return {
    id: String(group.id),
    displayName: String(group.displayName),
    status: group.status as GatewayGroupView["status"],
    exposure: {
      proxyEnabled: group.proxyEnabled !== false,
      ingressEnabled: group.ingressEnabled === true,
      directEnabled: group.directEnabled === true,
      ingressClass: typeof group.ingressClass === "string" ? group.ingressClass : null,
      publicHost: typeof group.publicHost === "string" ? group.publicHost : null,
      tlsSecret: typeof group.tlsSecret === "string" ? group.tlsSecret : null,
      proxyEndpoint: typeof group.proxyEndpoint === "string" ? group.proxyEndpoint : null,
      publicEndpoint: typeof group.publicEndpoint === "string" ? group.publicEndpoint : null,
    },
    endpointHints: Array.isArray(group.endpointHints)
      ? group.endpointHints.filter((value): value is string => typeof value === "string")
      : [],
    configVersion: Number(group.configVersion),
    createdAt: dateString(group.createdAt),
    updatedAt: dateString(group.updatedAt),
    nodes: mappedNodes,
  };
}

function dateString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && Number.isFinite(new Date(value).getTime())) return new Date(value).toISOString();
  throw new Error("Gateway timestamp is invalid");
}

type GatewayResultError = {
  code:
    | "binding_token_consumed"
    | "binding_token_expired"
    | "binding_token_invalid"
    | "gateway_company_mismatch"
    | "gateway_confirmation_mismatch"
    | "gateway_execution_model_route_unavailable"
    | "gateway_group_has_active_tasks"
    | "gateway_group_name_conflict"
    | "gateway_intent_conflict"
    | "gateway_intent_not_claimed"
    | "gateway_intent_not_found"
    | "gateway_not_found"
    | "gateway_node_busy"
    | "gateway_project_binding_ambiguous"
    | "gateway_project_has_active_tasks"
    | "gateway_project_not_bound"
    | "gateway_sequence_conflict"
    | "validation_failed";
};

type GatewayTx = {
  gatewayHaGroup: {
    findUnique(args: unknown): Promise<JsonRecord | null>;
    findMany(args: unknown): Promise<JsonRecord[]>;
    create(args: { data: JsonRecord }): Promise<JsonRecord>;
    updateMany(args: { where: JsonRecord; data: JsonRecord }): Promise<{ count: number }>;
    deleteMany(args: { where: JsonRecord }): Promise<{ count: number }>;
  };
  gatewayBindingToken: {
    findUnique(args: unknown): Promise<JsonRecord | null>;
    findMany(args: unknown): Promise<JsonRecord[]>;
    create(args: { data: JsonRecord }): Promise<JsonRecord>;
    updateMany(args: { where: JsonRecord; data: JsonRecord }): Promise<{ count: number }>;
    deleteMany(args: { where: JsonRecord }): Promise<{ count: number }>;
  };
  gatewayNode: {
    findUnique(args: unknown): Promise<JsonRecord | null>;
    findMany(args: unknown): Promise<JsonRecord[]>;
    create(args: { data: JsonRecord }): Promise<JsonRecord>;
    updateMany(args: { where: JsonRecord; data: JsonRecord }): Promise<{ count: number }>;
    deleteMany(args: { where: JsonRecord }): Promise<{ count: number }>;
  };
  gatewayRequestNonce: {
    deleteMany(args: { where: JsonRecord }): Promise<{ count: number }>;
  };
  gatewayEventInbox: {
    findUnique(args: unknown): Promise<JsonRecord | null>;
    findFirst(args: unknown): Promise<JsonRecord | null>;
    findMany(args: unknown): Promise<JsonRecord[]>;
    create(args: { data: JsonRecord }): Promise<JsonRecord>;
    count(args: { where: JsonRecord }): Promise<number>;
    deleteMany(args: { where: JsonRecord }): Promise<{ count: number }>;
  };
  gatewayWorkerProjection: {
    upsert(args: { where: JsonRecord; create: JsonRecord; update: JsonRecord }): Promise<JsonRecord>;
    findMany(args: unknown): Promise<JsonRecord[]>;
    deleteMany(args: { where: JsonRecord }): Promise<{ count: number }>;
  };
  gatewayModelSiteProjection: {
    findFirst(args: unknown): Promise<JsonRecord | null>;
    upsert(args: { where: JsonRecord; create: JsonRecord; update: JsonRecord }): Promise<JsonRecord>;
    findMany(args: unknown): Promise<JsonRecord[]>;
    deleteMany(args: { where: JsonRecord }): Promise<{ count: number }>;
  };
  gatewayCredentialProjection: {
    findFirst(args: unknown): Promise<JsonRecord | null>;
    upsert(args: { where: JsonRecord; create: JsonRecord; update: JsonRecord }): Promise<JsonRecord>;
    findMany(args: unknown): Promise<JsonRecord[]>;
    deleteMany(args: { where: JsonRecord }): Promise<{ count: number }>;
  };
  gatewayUsageProjection: {
    findUnique(args: unknown): Promise<JsonRecord | null>;
    count(args: { where: JsonRecord }): Promise<number>;
    create(args: { data: JsonRecord }): Promise<JsonRecord>;
    deleteMany(args: { where: JsonRecord }): Promise<{ count: number }>;
  };
  gatewayTaskIntent: {
    findUnique(args: unknown): Promise<JsonRecord | null>;
    findMany(args: unknown): Promise<JsonRecord[]>;
    create(args: { data: JsonRecord }): Promise<JsonRecord>;
    updateMany(args: { where: JsonRecord; data: JsonRecord }): Promise<{ count: number }>;
    count(args: { where: JsonRecord }): Promise<number>;
    deleteMany(args: { where: JsonRecord }): Promise<{ count: number }>;
  };
  task: {
    findUnique(args: unknown): Promise<JsonRecord | null>;
    findFirst(args: unknown): Promise<JsonRecord | null>;
    updateMany(args: { where: JsonRecord; data: JsonRecord }): Promise<{ count: number }>;
    count(args: { where: JsonRecord }): Promise<number>;
  };
  loopRun: {
    findUnique(args: unknown): Promise<JsonRecord | null>;
  };
  loopNodeRun: {
    findFirst(args: unknown): Promise<JsonRecord | null>;
  };
  loopNodeAttempt: {
    findFirst(args: unknown): Promise<JsonRecord | null>;
  };
  agentRun: {
    findUnique(args: unknown): Promise<JsonRecord | null>;
  };
  loopVersion: {
    findUnique(args: unknown): Promise<JsonRecord | null>;
  };
  project: {
    findUnique(args: unknown): Promise<JsonRecord | null>;
    findMany(args: unknown): Promise<JsonRecord[]>;
  };
  gatewayProjectBinding: {
    findUnique(args: unknown): Promise<JsonRecord | null>;
    findMany(args: unknown): Promise<JsonRecord[]>;
    create(args: { data: JsonRecord }): Promise<JsonRecord>;
    updateMany(args: { where: JsonRecord; data: JsonRecord }): Promise<{ count: number }>;
    deleteMany(args: { where: JsonRecord }): Promise<{ count: number }>;
  };
  gatewayPlatformOutbox: {
    create(args: { data: JsonRecord }): Promise<JsonRecord>;
    findMany(args: unknown): Promise<JsonRecord[]>;
    updateMany(args: { where: JsonRecord; data: JsonRecord }): Promise<{ count: number }>;
    deleteMany(args: { where: JsonRecord }): Promise<{ count: number }>;
  };
};

type GatewayDb = {
  $transaction<T>(callback: (tx: GatewayTx) => Promise<T>): Promise<T>;
};

export interface LocalGatewayDependencies {
  db: GatewayDb;
  now: Date;
  createId: (parts: readonly string[]) => string;
  send?: (event: GatewayPlatformOutboxEvent) => Promise<void>;
}

export interface GatewayRegistrationInput {
  bindingToken: string;
  installationId: string;
  companyId: string;
  haGroupId: string;
  publicKey: string;
  fingerprint: string;
  endpoint: string;
  role: "leader" | "standby";
  epoch: number;
  endpointHints: string[];
  agentVersion?: string;
  imageDigest?: string;
}

export interface GatewayRegistrationSuccess {
  nodeId: string;
  haGroupId: string;
  registeredAt: string;
}

export interface GatewayExposureView {
  proxyEnabled: boolean;
  ingressEnabled: boolean;
  directEnabled: boolean;
  ingressClass: string | null;
  publicHost: string | null;
  tlsSecret: string | null;
  proxyEndpoint: string | null;
  publicEndpoint: string | null;
}

export interface GatewayGroupView {
  id: string;
  displayName: string;
  exposure?: GatewayExposureView;
  status: "degraded" | "blocked_ha" | "ready" | "standby";
  endpointHints: string[];
  configVersion: number;
  createdAt: string;
  updatedAt: string;
  nodes: GatewayNodeView[];
}

export interface GatewayNodeView {
  id: string;
  deviceId: string;
  fingerprint: string;
  endpoint: string | null;
  role: "leader" | "standby";
  epoch: number;
  status: "online" | "offline" | "draining" | "revoked";
  lastSeenAt: string | null;
  agentVersion: string | null;
  imageDigest: string | null;
}

export interface GatewayManagementLaunchTarget {
  gatewayGroupId: string;
  displayName: string;
  companyDigest: string;
  companyId: string;
  endpoint: string;
  exposure?: GatewayExposureView;
  node: {
    id: string;
    role: "leader" | "standby";
    endpoint: string;
  };
}

export interface GatewayManagementLaunchTargetInput {
  companyId: string;
  gatewayGroupId: string;
  now: Date;
}

export interface GatewayExposureInput {
  proxyEnabled: boolean;
  ingressEnabled: boolean;
  directEnabled: boolean;
  ingressClass?: string | undefined;
  publicHost?: string | undefined;
  tlsSecret?: string | undefined;
  proxyEndpoint?: string | undefined;
  publicEndpoint?: string | undefined;
}

export interface CreateGatewayBindingInput {
  companyId: string;
  displayName: string;
  roleHint: "leader" | "standby";
  exposure?: GatewayExposureInput;
  now: Date;
  expiresAt: Date;
}

export interface CreateGatewayBindingSuccess {
  group: GatewayGroupView;
  binding: {
    id: string;
    roleHint: "leader" | "standby";
    expiresAt: string;
  };
  bindingToken: string;
}

export type GatewayLifecycleResult<T> = T | GatewayResultError;

export type GatewayGroupMaintenanceResult = GatewayLifecycleResult<GatewayGroupView>;

export type GatewayBindingReissueResult = GatewayLifecycleResult<CreateGatewayBindingSuccess>;

export interface GatewayNodeRevocationResult {
  nodeId: string;
  gatewayGroupId: string;
  status: "revoked";
  revokedAt: string;
}

export interface GatewayGroupDeletionResult {
  deleted: true;
  disposition: "archived" | "purged";
  gatewayGroupId: string;
}

export interface GatewayEventInput extends Omit<GatewayEvent, "occurredAt"> {
  occurredAt: string;
}

export interface GatewayUsageInput extends Omit<GatewayUsageEvent, "occurredAt"> {
  occurredAt: string;
}

export interface GatewayInventorySlotInput {
  slotId: string;
  health: "healthy" | "degraded" | "offline";
  lifecycle: "idle" | "busy" | "starting" | "draining" | "blocked";
  pluginVersionRefs: string[];
  agentVersionRef: string;
  imageReference?: string | undefined;
  imageDigest?: string | undefined;
  imageVersionId?: string | undefined;
}

export interface GatewayInventoryInput {
  gatewayId: string;
  companyId: string;
  slots: GatewayInventorySlotInput[];
  modelSites: GatewayInventoryModelSiteInput[];
  credentials?: GatewayInventoryCredentialInput[];
  observedAt: string;
}

export interface GatewayInventoryModelSiteInput {
  siteId: string;
  name: string;
  provider: string;
  protocol: "openai_responses" | "anthropic_messages";
  endpointHost: string;
  modelCount: number;
  models: string[];
  credentialVersion: number;
  health: "healthy" | "degraded" | "unavailable" | "unknown";
  configVersion: number;
  scopeRef: string;
}

export interface GatewayInventoryCredentialInput {
  projectId: string;
  name: string;
  purpose: "database" | "git" | "license" | "mcp" | "other";
  version: number;
  status: "configured" | "missing" | "rotation_required" | "revoked";
  scopeRef: string;
  lastUsedAt: string | null;
}

export interface GatewayPlatformOutboxEvent {
  id: string;
  topic: string;
  idempotencyKey: string;
  payload: unknown;
  attempts: number;
}

const DEFAULT_DEPENDENCIES: LocalGatewayDependencies = {
  db: prisma as unknown as GatewayDb,
  now: new Date(),
  createId: derivedPersistenceId,
};

function dependencies(input?: Partial<LocalGatewayDependencies>): LocalGatewayDependencies {
  return { ...DEFAULT_DEPENDENCIES, ...(input ?? {}) };
}

function required(value: string, field: string, max = 191): string {
  const normalized = value.trim();
  if (!normalized || normalized.length > max || /[\u0000-\u001f\u007f]/u.test(normalized)) {
    throw Object.assign(new Error(`${field} is invalid`), { code: "validation_failed" });
  }
  return normalized;
}

function multilineRequired(value: string, field: string, max: number): string {
  const normalized = value.trim();
  if (!normalized || normalized.length > max || /[^\P{C}\n]/u.test(normalized)) {
    throw Object.assign(new Error(`${field} is invalid`), { code: "validation_failed" });
  }
  return normalized;
}

function validDate(value: Date, field: string): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new Error(`${field} is invalid`);
  return value;
}

function isGatewayInventoryCredential(value: unknown): value is GatewayInventoryCredentialInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  return keys.length === 7
    && keys.every((key, index) => key === [
      "lastUsedAt",
      "name",
      "projectId",
      "purpose",
      "scopeRef",
      "status",
      "version",
    ][index])
    && typeof Reflect.get(value, "projectId") === "string"
    && typeof Reflect.get(value, "name") === "string"
    && typeof Reflect.get(value, "purpose") === "string"
    && Number.isInteger(Reflect.get(value, "version"))
    && typeof Reflect.get(value, "status") === "string"
    && typeof Reflect.get(value, "scopeRef") === "string"
    && (Reflect.get(value, "lastUsedAt") === null || typeof Reflect.get(value, "lastUsedAt") === "string");
}

function validWorkerImageMetadata(slot: GatewayInventorySlotInput): boolean {
  const values = [slot.imageReference, slot.imageDigest, slot.imageVersionId];
  if (values.every((value) => value === undefined)) return true;
  return typeof slot.imageReference === "string"
    && /^[^\s]+@sha256:[a-f0-9]{64}$/u.test(slot.imageReference)
    && typeof slot.imageDigest === "string"
    && /^sha256:[a-f0-9]{64}$/u.test(slot.imageDigest)
    && slot.imageReference.endsWith(`@${slot.imageDigest}`)
    && typeof slot.imageVersionId === "string"
    && /^[a-f0-9]{32}$/u.test(slot.imageVersionId);
}

function digest(parts: readonly string[]): string {
  return createHash("md5").update(parts.join("\0")).digest("hex");
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function uniqueConstraintViolation(error: unknown): { fields: string[]; index: string | null } | null {
  if (!isPrismaUniqueConstraintError(error)) return null;
  const meta = error && typeof error === "object" ? Reflect.get(error, "meta") : null;
  if (!meta || typeof meta !== "object") return null;
  const target = Reflect.get(meta, "target");
  const adapterError = Reflect.get(meta, "driverAdapterError");
  const constraint = adapterError && typeof adapterError === "object"
    ? Reflect.get(adapterError, "cause") && typeof Reflect.get(adapterError, "cause") === "object"
      ? Reflect.get(Reflect.get(adapterError, "cause") as object, "constraint")
      : Reflect.get(adapterError, "constraint")
    : null;
  const fields = Array.isArray(target)
    ? target.filter((field): field is string => typeof field === "string")
    : constraint && typeof constraint === "object" && Array.isArray(Reflect.get(constraint, "fields"))
      ? (Reflect.get(constraint, "fields") as unknown[]).filter((field): field is string => typeof field === "string")
      : [];
  const index = constraint && typeof constraint === "object" && typeof Reflect.get(constraint, "index") === "string"
    ? Reflect.get(constraint, "index") as string
    : null;
  return fields.length > 0 || index ? { fields, index } : null;
}

function isExpectedGatewayDuplicate(error: unknown, expectedFields: readonly string[]): boolean {
  const violation = uniqueConstraintViolation(error);
  if (!violation) return false;
  if (violation.fields.length > 0) {
    return violation.fields.length === expectedFields.length
      && expectedFields.every((field) => violation.fields.includes(field));
  }
  const normalized = violation.index?.toLowerCase();
  return Boolean(normalized && expectedFields.every((field) => normalized.includes(field.toLowerCase())));
}

function platformTaskStatus(
  eventType: string,
  payload: JsonRecord,
): { status: string; category: string; startedAt?: Date; completedAt?: Date } | null {
  const gatewayState = typeof payload.executionState === "string" ? payload.executionState : null;
  const mapped = gatewayState
    ? ({
        queued: ["pending", "todo"],
        slot_reserved: ["pending", "todo"],
        dispatching: ["pending", "todo"],
        preparing: ["active", "in_progress"],
        running: ["active", "in_progress"],
        blocked: ["blocked", "blocked"],
        awaiting_approval: ["blocked", "blocked"],
        resuming: ["active", "in_progress"],
        cleanup_pending: ["verifying", "in_progress"],
        succeeded: ["completed", "completed"],
        failed: ["interrupted", "in_progress"],
        cancelled: ["cancelled", "cancelled"],
        released: ["completed", "completed"],
      } as Record<string, [string, string]>)[gatewayState]
    : null;
  const inferred = ({
    "task.started": ["active", "in_progress"],
    "task.completed": ["completed", "completed"],
    "task.blocked": ["blocked", "blocked"],
    "task.interrupted": ["interrupted", "in_progress"],
    "task.cancelled": ["cancelled", "cancelled"],
  } as Record<string, [string, string]>)[eventType];
  const status = mapped ?? inferred;
  if (!status) return null;
  return {
    status: status[0],
    category: status[1],
    ...(status[0] === "active" ? { startedAt: observedEventTime(payload) } : {}),
    ...(["completed", "cancelled"].includes(status[0]) ? { completedAt: observedEventTime(payload) } : {}),
  };
}

function observedEventTime(payload: JsonRecord): Date {
  const observed = typeof payload.occurredAt === "string" ? new Date(payload.occurredAt) : new Date();
  return Number.isFinite(observed.getTime()) ? observed : new Date();
}

export function gatewayCompanyDigest(companyId: string): string {
  return digest(["gateway-company", required(companyId, "companyId", 64)]);
}

export function gatewayProjectDigest(projectId: string): string {
  return digest(["gateway-project", required(projectId, "projectId", 64)]);
}

export function gatewayTaskDigest(taskId: string): string {
  return digest(["gateway-task", required(taskId, "taskId", 191)]);
}

export function gatewaySlotDigest(slotId: string): string {
  return digest(["gateway-slot", required(slotId, "slotId", 191)]);
}

export function hashGatewayBindingToken(token: string): string {
  return sha256(required(token, "bindingToken", 512));
}

function normalizeGatewayExposure(input: GatewayExposureInput | undefined): GatewayExposureInput {
  const proxyEnabled = input?.proxyEnabled !== false;
  const ingressEnabled = input?.ingressEnabled === true;
  const directEnabled = input?.directEnabled === true;
  if (!proxyEnabled && !ingressEnabled && !directEnabled) {
    throw Object.assign(new Error("至少选择一种网关入口"), { code: "gateway_exposure_required" });
  }
  if (ingressEnabled) {
    if (!input?.ingressClass?.trim()) throw Object.assign(new Error("IngressClass 必填"), { code: "gateway_ingress_class_required" });
    if (!input?.publicHost?.trim()) throw Object.assign(new Error("Ingress 域名必填"), { code: "gateway_public_host_required" });
  }
  return {
    proxyEnabled,
    ingressEnabled,
    directEnabled,
    ...(input?.ingressClass ? { ingressClass: input.ingressClass.trim() } : {}),
    ...(input?.publicHost ? { publicHost: input.publicHost.trim() } : {}),
    ...(input?.tlsSecret ? { tlsSecret: input.tlsSecret.trim() } : {}),
    ...(input?.proxyEndpoint ? { proxyEndpoint: input.proxyEndpoint.trim() } : {}),
    ...(input?.publicEndpoint ? { publicEndpoint: input.publicEndpoint.trim() } : {}),
  };
}

export async function createGatewayBinding(
  input: CreateGatewayBindingInput,
  overrides?: Partial<LocalGatewayDependencies>,
): Promise<CreateGatewayBindingSuccess> {
  const deps = dependencies(overrides);
  const companyId = required(input.companyId, "companyId", 64);
  const displayName = required(input.displayName, "displayName");
  const now = validDate(input.now, "now");
  const expiresAt = validDate(input.expiresAt, "expiresAt");
  if (expiresAt <= now || expiresAt.getTime() - now.getTime() > 24 * 60 * 60_000) {
    throw Object.assign(new Error("expiresAt must be within 24 hours"), { code: "validation_failed" });
  }
  if (input.roleHint !== "leader" && input.roleHint !== "standby") {
    throw Object.assign(new Error("roleHint is invalid"), { code: "validation_failed" });
  }
  const companyDigest = gatewayCompanyDigest(companyId);
  const exposure = normalizeGatewayExposure(input.exposure);
  const haGroupId = digest(["gateway-ha-group", companyDigest, displayName.toLowerCase()]);
  const bindingToken = `htgw_${randomBytes(32).toString("base64url")}`;
  const tokenHash = hashGatewayBindingToken(bindingToken);
  const bindingId = createGatewayBindingTokenId({
    companyDigest,
    haGroupId,
    nonce: randomBytes(24).toString("base64url"),
  });

  return deps.db.$transaction(async (tx) => {
    const existing = await tx.gatewayHaGroup.findUnique({ where: { id: haGroupId } });
    if (existing && existing.companyDigest !== companyDigest) {
      throw Object.assign(new Error("Gateway group identity collision"), { code: "validation_failed" });
    }
    const group = existing ?? await tx.gatewayHaGroup.create({
      data: {
        id: haGroupId,
        companyDigest,
        displayName,
        status: "standby",
        endpointHints: [],
        ...exposure,
        configVersion: 1,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
      },
    });
    if (existing?.archivedAt) {
      await tx.gatewayHaGroup.updateMany({
        where: { id: haGroupId, companyDigest },
        data: {
          displayName,
          status: "standby",
          endpointHints: [],
          ...exposure,
          configVersion: { increment: 1 },
          archivedAt: null,
          updatedAt: now,
        },
      });
      group.displayName = displayName;
      group.status = "standby";
      group.endpointHints = [];
      Object.assign(group, exposure);
      group.configVersion = Number(group.configVersion) + 1;
      group.archivedAt = null;
      group.updatedAt = now;
    }
    await tx.gatewayBindingToken.create({
      data: {
        id: bindingId,
        companyDigest,
        haGroupId,
        tokenHash,
        roleHint: input.roleHint,
        expiresAt,
        consumedAt: null,
        consumedNodeId: null,
        createdAt: now,
      },
    });
    await tx.gatewayBindingToken.updateMany({
      where: {
        haGroupId,
        consumedAt: null,
        consumedNodeId: null,
        id: { not: bindingId },
      },
      data: { consumedAt: now },
    });
    return {
      group: mapGatewayGroup(group, []),
      binding: {
        id: bindingId,
        roleHint: input.roleHint,
        expiresAt: expiresAt.toISOString(),
      },
      bindingToken,
    };
  });
}

export async function listGatewayGroups(
  input: { companyId: string },
  overrides?: Partial<LocalGatewayDependencies>,
): Promise<GatewayGroupView[]> {
  const deps = dependencies(overrides);
  const now = validDate(deps.now, "now");
  const companyDigest = gatewayCompanyDigest(required(input.companyId, "companyId", 64));
  return deps.db.$transaction(async (tx) => {
    const groups = await tx.gatewayHaGroup.findMany({
      where: { companyDigest, archivedAt: null },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      take: 100,
    });
    if (groups.length === 0) return [];
    const nodes = await tx.gatewayNode.findMany({
      where: { companyDigest, haGroupId: { in: groups.map((group) => group.id) } },
      orderBy: [{ lastSeenAt: "desc" }, { id: "asc" }],
      take: 1_000,
    });
    // Liveness is derived for reads. Heartbeat/auth writes own persisted status,
    // so two dashboard requests cannot turn a display refresh into a DB write conflict.
    return groups.map((group) => {
      const groupNodes = nodes.filter((node) => node.haGroupId === group.id);
      const view = mapGatewayGroup(group, groupNodes, now);
      return view.status === "ready" && view.nodes.length > 0
        && !view.nodes.some((node) => node.status === "online")
        ? { ...view, status: "degraded" as const }
        : view;
    });
  });
}

export async function readGatewayManagementLaunchTarget(
  input: GatewayManagementLaunchTargetInput,
  overrides?: Partial<LocalGatewayDependencies>,
): Promise<GatewayManagementLaunchTarget | null> {
  const deps = dependencies(overrides);
  const now = validDate(input.now, "now");
  const companyId = required(input.companyId, "companyId", 64);
  const gatewayGroupId = required(input.gatewayGroupId, "gatewayGroupId", 32);
  if (!/^[a-f0-9]{32}$/u.test(gatewayGroupId)) {
    throw Object.assign(new Error("gatewayGroupId is invalid"), { code: "validation_failed" });
  }
  const companyDigest = gatewayCompanyDigest(companyId);
  return deps.db.$transaction(async (tx) => {
    const group = await tx.gatewayHaGroup.findUnique({
      where: { id: gatewayGroupId },
    });
    if (!group || group.companyDigest !== companyDigest || group.archivedAt) return null;
    const nodes = await tx.gatewayNode.findMany({
      where: {
        companyDigest,
        haGroupId: gatewayGroupId,
        status: "online",
        revokedAt: null,
        lastSeenAt: { gt: new Date(now.getTime() - NODE_HEARTBEAT_STALE_MS) },
      },
      orderBy: [{ lastSeenAt: "desc" }, { id: "asc" }],
      take: 20,
    });
    const node = nodes.find((candidate) => publicGatewayEndpoint(
      typeof candidate.endpoint === "string" ? candidate.endpoint : undefined,
    ));
    if (!node || (node.role !== "leader" && node.role !== "standby")) return null;
    const endpoint = publicGatewayEndpoint(
      typeof node.endpoint === "string" ? node.endpoint : undefined,
    );
    if (!endpoint) return null;
    return {
      gatewayGroupId,
      displayName: String(group.displayName),
      companyDigest,
      companyId,
      endpoint,
      exposure: {
        proxyEnabled: group.proxyEnabled !== false,
        ingressEnabled: group.ingressEnabled === true,
        directEnabled: group.directEnabled === true,
        ingressClass: typeof group.ingressClass === "string" ? group.ingressClass : null,
        publicHost: typeof group.publicHost === "string" ? group.publicHost : null,
        tlsSecret: typeof group.tlsSecret === "string" ? group.tlsSecret : null,
        proxyEndpoint: typeof group.proxyEndpoint === "string" ? group.proxyEndpoint : null,
        publicEndpoint: typeof group.publicEndpoint === "string" ? group.publicEndpoint : null,
      },
      node: {
        id: String(node.id),
        role: node.role,
        endpoint,
      },
    };
  });
}

export async function renameGatewayGroup(input: {
  companyId: string;
  gatewayGroupId: string;
  displayName: string;
  now: Date;
}, overrides?: Partial<LocalGatewayDependencies>): Promise<GatewayGroupMaintenanceResult> {
  const deps = dependencies(overrides);
  const companyDigest = gatewayCompanyDigest(required(input.companyId, "companyId", 64));
  const gatewayGroupId = required(input.gatewayGroupId, "gatewayGroupId", 32);
  const displayName = required(input.displayName, "displayName");
  const now = validDate(input.now, "now");
  return deps.db.$transaction(async (tx) => {
    const group = await tx.gatewayHaGroup.findUnique({ where: { id: gatewayGroupId } });
    if (!group || group.companyDigest !== companyDigest || group.archivedAt) {
      return { code: "gateway_not_found" };
    }
    const normalizedName = displayName.toLowerCase();
    const groups = await tx.gatewayHaGroup.findMany({
      where: { companyDigest },
      take: 1_000,
    });
    if (groups.some((candidate) => (
      candidate.id !== gatewayGroupId
      && String(candidate.displayName).trim().toLowerCase() === normalizedName
    ))) {
      return { code: "gateway_group_name_conflict" };
    }
    await tx.gatewayHaGroup.updateMany({
      where: { id: gatewayGroupId, companyDigest },
      data: {
        displayName,
        configVersion: { increment: 1 },
        updatedAt: now,
      },
    });
    const nodes = await tx.gatewayNode.findMany({
      where: { companyDigest, haGroupId: gatewayGroupId },
      orderBy: [{ lastSeenAt: "desc" }, { id: "asc" }],
      take: 1_000,
    });
    return mapGatewayGroup({
      ...group,
      displayName,
      updatedAt: now,
    }, nodes);
  });
}

export async function reissueGatewayBinding(input: {
  companyId: string;
  gatewayGroupId: string;
  roleHint: "leader" | "standby";
  now: Date;
  expiresAt: Date;
}, overrides?: Partial<LocalGatewayDependencies>): Promise<GatewayBindingReissueResult> {
  const deps = dependencies(overrides);
  const companyDigest = gatewayCompanyDigest(required(input.companyId, "companyId", 64));
  const gatewayGroupId = required(input.gatewayGroupId, "gatewayGroupId", 32);
  const now = validDate(input.now, "now");
  const expiresAt = validDate(input.expiresAt, "expiresAt");
  if (expiresAt <= now || expiresAt.getTime() - now.getTime() > 24 * 60 * 60_000) {
    throw Object.assign(new Error("expiresAt must be within 24 hours"), { code: "validation_failed" });
  }
  if (input.roleHint !== "leader" && input.roleHint !== "standby") {
    throw Object.assign(new Error("roleHint is invalid"), { code: "validation_failed" });
  }
  const bindingToken = `htgw_${randomBytes(32).toString("base64url")}`;
  const tokenHash = hashGatewayBindingToken(bindingToken);
  const bindingId = createGatewayBindingTokenId({
    companyDigest,
    haGroupId: gatewayGroupId,
    nonce: randomBytes(24).toString("base64url"),
  });
  return deps.db.$transaction(async (tx) => {
    const group = await tx.gatewayHaGroup.findUnique({ where: { id: gatewayGroupId } });
    if (!group || group.companyDigest !== companyDigest || group.archivedAt) {
      return { code: "gateway_not_found" };
    }
    await tx.gatewayBindingToken.create({
      data: {
        id: bindingId,
        companyDigest,
        haGroupId: gatewayGroupId,
        tokenHash,
        roleHint: input.roleHint,
        expiresAt,
        consumedAt: null,
        consumedNodeId: null,
        createdAt: now,
      },
    });
    await tx.gatewayBindingToken.updateMany({
      where: {
        haGroupId: gatewayGroupId,
        consumedAt: null,
        consumedNodeId: null,
        id: { not: bindingId },
      },
      data: { consumedAt: now },
    });
    const nodes = await tx.gatewayNode.findMany({
      where: { companyDigest, haGroupId: gatewayGroupId },
      orderBy: [{ lastSeenAt: "desc" }, { id: "asc" }],
      take: 1_000,
    });
    return {
      group: mapGatewayGroup(group, nodes),
      binding: { id: bindingId, roleHint: input.roleHint, expiresAt: expiresAt.toISOString() },
      bindingToken,
    };
  });
}

export async function revokeGatewayNode(input: {
  companyId: string;
  gatewayGroupId: string;
  nodeId: string;
  now: Date;
}, overrides?: Partial<LocalGatewayDependencies>): Promise<GatewayLifecycleResult<GatewayNodeRevocationResult>> {
  const deps = dependencies(overrides);
  const companyDigest = gatewayCompanyDigest(required(input.companyId, "companyId", 64));
  const gatewayGroupId = required(input.gatewayGroupId, "gatewayGroupId", 32);
  const nodeId = required(input.nodeId, "nodeId", 32);
  const now = validDate(input.now, "now");
  return deps.db.$transaction(async (tx) => {
    const group = await tx.gatewayHaGroup.findUnique({ where: { id: gatewayGroupId } });
    if (!group || group.companyDigest !== companyDigest || group.archivedAt) {
      return { code: "gateway_not_found" };
    }
    const node = await tx.gatewayNode.findUnique({ where: { id: nodeId } });
    if (!node || node.companyDigest !== companyDigest || node.haGroupId !== gatewayGroupId) {
      return { code: "gateway_not_found" };
    }
    if (node.status === "revoked") {
      return {
        nodeId,
        gatewayGroupId,
        status: "revoked" as const,
        revokedAt: (node.revokedAt instanceof Date ? node.revokedAt : now).toISOString(),
      };
    }
    const busy = await tx.gatewayWorkerProjection.findMany({
      where: { companyDigest, gatewayId: nodeId, lifecycle: { in: ["busy", "starting", "draining"] } },
      take: 1,
    });
    if (busy.length > 0) return { code: "gateway_node_busy" };
    await tx.gatewayNode.updateMany({
      where: { id: nodeId, companyDigest, haGroupId: gatewayGroupId, status: { not: "revoked" } },
      data: { status: "revoked", revokedAt: now, updatedAt: now },
    });
    const remaining = await tx.gatewayNode.findMany({
      where: { companyDigest, haGroupId: gatewayGroupId, status: { not: "revoked" } },
      take: 1,
    });
    await tx.gatewayHaGroup.updateMany({
      where: { id: gatewayGroupId, companyDigest },
      data: { status: remaining.length > 0 ? "ready" : "standby", updatedAt: now },
    });
    return { nodeId, gatewayGroupId, status: "revoked" as const, revokedAt: now.toISOString() };
  });
}

export async function deleteGatewayGroup(input: {
  companyId: string;
  gatewayGroupId: string;
  confirmation: string;
  now: Date;
}, overrides?: Partial<LocalGatewayDependencies>): Promise<GatewayLifecycleResult<GatewayGroupDeletionResult>> {
  const deps = dependencies(overrides);
  const companyDigest = gatewayCompanyDigest(required(input.companyId, "companyId", 64));
  const gatewayGroupId = required(input.gatewayGroupId, "gatewayGroupId", 32);
  const confirmation = required(input.confirmation, "confirmation");
  const now = validDate(input.now, "now");
  return deps.db.$transaction(async (tx) => {
    const group = await tx.gatewayHaGroup.findUnique({ where: { id: gatewayGroupId } });
    if (!group || group.companyDigest !== companyDigest) return { code: "gateway_not_found" };
    if (String(group.displayName) !== confirmation) return { code: "gateway_confirmation_mismatch" };

    const activeIntents = await tx.gatewayTaskIntent.count({
      where: {
        companyDigest,
        haGroupId: gatewayGroupId,
        status: { in: ["ready", "dispatched"] },
      },
    });
    if (activeIntents > 0) return { code: "gateway_group_has_active_tasks" };
    const taskIntents = await tx.gatewayTaskIntent.count({
      where: { companyDigest, haGroupId: gatewayGroupId },
    });
    const taskEvents = await tx.gatewayEventInbox.count({
      where: { companyDigest, haGroupId: gatewayGroupId, taskDigest: { not: null } },
    });
    const usageHistory = await tx.gatewayUsageProjection.count({
      where: { companyDigest, haGroupId: gatewayGroupId },
    });
    if (taskIntents > 0 || taskEvents > 0 || usageHistory > 0) {
      await tx.gatewayNode.updateMany({
        where: { companyDigest, haGroupId: gatewayGroupId, status: { not: "revoked" } },
        data: { status: "revoked", revokedAt: now, updatedAt: now },
      });
      await tx.gatewayBindingToken.updateMany({
        where: { companyDigest, haGroupId: gatewayGroupId, consumedAt: null },
        data: { consumedAt: now },
      });
      await tx.gatewayProjectBinding.updateMany({
        where: { companyDigest, haGroupId: gatewayGroupId, status: "active" },
        data: { status: "inactive", configVersion: { increment: 1 }, updatedAt: now },
      });
      await tx.gatewayHaGroup.updateMany({
        where: { id: gatewayGroupId, companyDigest },
        data: {
          status: "archived",
          archivedAt: now,
          configVersion: { increment: 1 },
          updatedAt: now,
        },
      });
      return { deleted: true, disposition: "archived" as const, gatewayGroupId };
    }

    const events = await tx.gatewayEventInbox.findMany({
      where: { companyDigest, haGroupId: gatewayGroupId },
      select: { id: true },
      take: 1_000,
    });
    const eventIds = events.map((event) => String(event.id));
    if (eventIds.length > 0) {
      await tx.gatewayPlatformOutbox.deleteMany({ where: { eventInboxId: { in: eventIds } } });
    }
    await tx.gatewayPlatformOutbox.deleteMany({
      where: { companyDigest, haGroupId: gatewayGroupId },
    });
    await tx.gatewayEventInbox.deleteMany({ where: { companyDigest, haGroupId: gatewayGroupId } });
    await tx.gatewayWorkerProjection.deleteMany({ where: { companyDigest, haGroupId: gatewayGroupId } });

    const nodes = await tx.gatewayNode.findMany({
      where: { companyDigest, haGroupId: gatewayGroupId },
      select: { id: true },
      take: 1_000,
    });
    const nodeIds = nodes.map((node) => String(node.id));
    if (nodeIds.length > 0) {
      await tx.gatewayBindingToken.updateMany({
        where: { haGroupId: gatewayGroupId, consumedNodeId: { in: nodeIds } },
        data: { consumedNodeId: null },
      });
      await tx.gatewayRequestNonce.deleteMany({ where: { gatewayId: { in: nodeIds } } });
    }
    await tx.gatewayBindingToken.deleteMany({ where: { companyDigest, haGroupId: gatewayGroupId } });
    await tx.gatewayProjectBinding.deleteMany({ where: { companyDigest, haGroupId: gatewayGroupId } });
    await tx.gatewayNode.deleteMany({ where: { companyDigest, haGroupId: gatewayGroupId } });
    await tx.gatewayHaGroup.deleteMany({ where: { id: gatewayGroupId, companyDigest } });
    return { deleted: true, disposition: "purged" as const, gatewayGroupId };
  });
}

export async function registerGateway(
  input: GatewayRegistrationInput,
  overrides?: Partial<LocalGatewayDependencies>,
): Promise<GatewayRegistrationSuccess | GatewayResultError> {
  const deps = dependencies(overrides);
  const bindingTokenHash = hashGatewayBindingToken(input.bindingToken);
  const companyId = required(input.companyId, "companyId", 64);
  const companyDigest = gatewayCompanyDigest(companyId);
  const haGroupId = required(input.haGroupId, "haGroupId", 32);
  if (!/^[a-f0-9]{32}$/u.test(haGroupId)) throw new Error("haGroupId is invalid");
  const installationId = required(input.installationId, "installationId");
  if (!/^sha256:[a-f0-9]{64}$/u.test(input.fingerprint)) throw new Error("fingerprint is invalid");
  const publicKey = multilineRequired(input.publicKey, "publicKey", 16_384);
  const endpoint = required(input.endpoint, "endpoint", 1_024);
  if (input.role !== "leader" && input.role !== "standby") throw new Error("role is invalid");
  if (!Number.isSafeInteger(input.epoch) || input.epoch < 1) throw new Error("epoch is invalid");
  const now = validDate(deps.now, "now");

  return deps.db.$transaction(async (tx) => {
    const token = await tx.gatewayBindingToken.findUnique({ where: { tokenHash: bindingTokenHash } });
    if (!token || token.companyDigest !== companyDigest || token.haGroupId !== haGroupId) {
      return { code: "binding_token_invalid" };
    }
    if (token.consumedAt) {
      return token.consumedNodeId ? { code: "binding_token_consumed" } : { code: "binding_token_invalid" };
    }
    if (!(token.expiresAt instanceof Date) || token.expiresAt <= now) return { code: "binding_token_expired" };
    if (token.roleHint !== input.role) return { code: "binding_token_invalid" };
    const group = await tx.gatewayHaGroup.findUnique({ where: { id: haGroupId } });
    if (!group || group.companyDigest !== companyDigest) return { code: "gateway_company_mismatch" };
    const installationDigest = digest(["gateway-installation", installationId]);
    const nodeId = deps.createId(["gateway-node", companyDigest, installationDigest]);
    const existingNode = await tx.gatewayNode.findUnique({ where: { id: nodeId } });
    if (existingNode) return { code: "binding_token_invalid" };
    const hints = [...new Set(input.endpointHints.map((value) => required(value, "endpointHint", 1_024)))].sort();
    await tx.gatewayNode.create({
      data: {
        id: nodeId,
        haGroupId,
        companyDigest,
        installationDigest,
        installationRef: installationId,
        publicKey,
        fingerprint: input.fingerprint,
        endpoint,
        agentVersion: input.agentVersion?.trim() || null,
        imageDigest: input.imageDigest?.trim() || null,
        role: input.role,
        epoch: input.epoch,
        status: "online",
        lastSequence: 0,
        lastSeenAt: now,
        revokedAt: null,
        createdAt: now,
        updatedAt: now,
      },
    });
    const consumed = await tx.gatewayBindingToken.updateMany({
      where: { id: token.id, consumedAt: null },
      data: { consumedAt: now, consumedNodeId: nodeId },
    });
    if (consumed.count !== 1) throw new Error("Gateway binding token was consumed concurrently");
    await tx.gatewayHaGroup.updateMany({
      where: { id: haGroupId, companyDigest },
      data: { status: "ready", endpointHints: hints, updatedAt: now },
    });
    return { nodeId, haGroupId, registeredAt: now.toISOString() };
  });
}

export async function applyGatewayEventOnce(
  input: GatewayEventInput,
  overrides?: Partial<LocalGatewayDependencies>,
): Promise<
  | { applied: true; duplicate: false }
  | { applied: false; duplicate: true }
  | (GatewayResultError & { applied: false; duplicate: false })
> {
  const deps = dependencies(overrides);
  const event = gatewayEventSchema.parse(input);
  const companyDigest = gatewayCompanyDigest(event.companyId);
  const occurredAt = validDate(new Date(event.occurredAt), "occurredAt");
  try {
    return await deps.db.$transaction(async (tx) => {
      const node = await tx.gatewayNode.findUnique({ where: { id: event.gatewayId } });
      if (!node) {
        return { applied: false, duplicate: false, code: "gateway_not_found" };
      }
      if (node.companyDigest !== companyDigest) {
        return { applied: false, duplicate: false, code: "gateway_company_mismatch" };
      }
      const duplicateBySequence = await tx.gatewayEventInbox.findUnique({
        where: { gatewayId_sequence: { gatewayId: event.gatewayId, sequence: event.sequence } },
      });
      const duplicateByKey = await tx.gatewayEventInbox.findUnique({
        where: { gatewayId_idempotencyKey: { gatewayId: event.gatewayId, idempotencyKey: event.idempotencyKey } },
      });
      if (duplicateBySequence || duplicateByKey) return { applied: false, duplicate: true };

      const inboxId = deps.createId(["gateway-event-inbox", event.gatewayId, String(event.sequence), event.idempotencyKey]);
      const payload = event.payload;
      const taskStatus = platformTaskStatus(event.type, payload);
      const projectId = event.taskId && taskStatus && typeof payload.projectId === "string"
        ? required(payload.projectId, "projectId", 64)
        : null;
      if (event.taskId && taskStatus && projectId) {
        const task = await tx.task.findFirst({
          where: { id: event.taskId, projectId },
          select: { id: true },
        });
        if (!task) return { applied: false, duplicate: false, code: "gateway_company_mismatch" };
      }
      const slotId = typeof payload.slotId === "string" ? payload.slotId : `task:${event.taskId ?? event.id}`;
      const slotDigest = gatewaySlotDigest(slotId);
      const taskDigest = event.taskId ? gatewayTaskDigest(event.taskId) : null;
      const health = typeof payload.workerHealth === "string" ? payload.workerHealth : "degraded";
      const lifecycle = typeof payload.workerLifecycle === "string" ? payload.workerLifecycle : "blocked";
      const blockReason = typeof payload.blockReason === "string" ? payload.blockReason : null;
      const projectionId = deps.createId(["gateway-worker-projection", event.gatewayId, slotDigest]);
      await tx.gatewayEventInbox.create({
        data: {
          id: inboxId,
          companyDigest,
          gatewayId: event.gatewayId,
          haGroupId: node.haGroupId,
          sequence: event.sequence,
          idempotencyKey: event.idempotencyKey,
          eventType: event.type,
          taskDigest,
          occurredAt,
          payload,
          appliedAt: deps.now,
          createdAt: deps.now,
        },
      });
      await tx.gatewayWorkerProjection.upsert({
        where: { haGroupId_slotDigest: { haGroupId: node.haGroupId, slotDigest } },
        create: {
          id: projectionId,
          companyDigest,
          gatewayId: event.gatewayId,
          haGroupId: node.haGroupId,
          slotDigest,
          health,
          lifecycle,
          blockReason,
          taskDigest,
          agentRef: null,
          modelRouteRef: null,
          projection: { eventType: event.type, state: payload },
          observedAt: occurredAt,
          createdAt: deps.now,
          updatedAt: deps.now,
        },
        update: {
          gatewayId: event.gatewayId,
          health,
          lifecycle,
          blockReason,
          taskDigest,
          projection: { eventType: event.type, state: payload },
          observedAt: occurredAt,
          updatedAt: deps.now,
        },
      });
      if (event.taskId && taskStatus && projectId) {
        const updated = await tx.task.updateMany({
          where: { id: event.taskId, projectId },
          data: {
            status: taskStatus.status,
            statusCategory: taskStatus.category,
            ...(taskStatus.startedAt ? { startedAt: taskStatus.startedAt } : {}),
            ...(taskStatus.completedAt ? { completedAt: taskStatus.completedAt } : {}),
            updatedAt: deps.now,
          },
        });
        if (updated.count !== 1) throw new Error("gateway_task_projection_conflict");
      }
      await appendPlatformOutboxEvent(tx, {
        id: deps.createId(["gateway-platform-outbox", inboxId]),
        eventInboxId: inboxId,
        haGroupId: String(node.haGroupId),
        companyDigest,
        topic: "gateway.event.applied",
        idempotencyKey: `${event.gatewayId}:${event.sequence}:${event.idempotencyKey}`,
        payload: {
          eventId: event.id,
          gatewayId: event.gatewayId,
          eventType: event.type,
          sequence: event.sequence,
          occurredAt: event.occurredAt,
        },
        availableAt: deps.now,
      });
      return { applied: true, duplicate: false };
    });
  } catch (error) {
    if (isExpectedGatewayDuplicate(error, ["gatewayId", "sequence"])
      || isExpectedGatewayDuplicate(error, ["gatewayId", "idempotencyKey"])) {
      return { applied: false, duplicate: true };
    }
    throw error;
  }
}

export async function applyGatewayUsageOnce(
  input: GatewayUsageInput,
  overrides?: Partial<LocalGatewayDependencies>,
): Promise<
  | { applied: true; duplicate: false }
  | { applied: false; duplicate: true }
  | (GatewayResultError & { applied: false; duplicate: false })
> {
  const deps = dependencies(overrides);
  const usage = gatewayUsageEventSchema.parse(input);
  const companyDigest = gatewayCompanyDigest(usage.companyId);
  const occurredAt = validDate(new Date(usage.occurredAt), "occurredAt");
  try {
    return await deps.db.$transaction(async (tx) => {
      const node = await tx.gatewayNode.findUnique({ where: { id: usage.gatewayId } });
      if (!node) {
        return { applied: false, duplicate: false, code: "gateway_not_found" };
      }
      if (node.companyDigest !== companyDigest) {
        return { applied: false, duplicate: false, code: "gateway_company_mismatch" };
      }
      const duplicate = await tx.gatewayUsageProjection.findUnique({ where: { idempotencyKey: usage.idempotencyKey } });
      if (duplicate) return { applied: false, duplicate: true };
      await tx.gatewayUsageProjection.create({
        data: {
          id: deps.createId(["gateway-usage", usage.gatewayId, usage.idempotencyKey]),
          companyDigest,
          gatewayId: usage.gatewayId,
          haGroupId: node.haGroupId,
          idempotencyKey: usage.idempotencyKey,
          taskDigest: gatewayTaskDigest(usage.taskId),
          attemptDigest: digest(["gateway-attempt", usage.attemptId]),
          requestDigest: digest(["gateway-request", usage.requestId]),
          modelRef: usage.model,
          channelRef: usage.channelRef,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costMicroUsd: Math.round(usage.costUsd * 1_000_000),
          measurement: usage.measurement,
          budgetVersion: usage.budgetVersion,
          occurredAt,
          createdAt: deps.now,
        },
      });
      return { applied: true, duplicate: false };
    });
  } catch (error) {
    if (isExpectedGatewayDuplicate(error, ["idempotencyKey"])) return { applied: false, duplicate: true };
    throw error;
  }
}

export async function recordGatewayHeartbeat(
  input: {
    gatewayId: string;
    companyId: string;
    status: "online" | "offline" | "draining";
    epoch: number;
    observedAt: string;
    endpoint?: string | undefined;
    endpointHints?: string[] | undefined;
    agentVersion?: string | undefined;
    imageDigest?: string | undefined;
  },
  overrides?: Partial<LocalGatewayDependencies>,
): Promise<
  | { gatewayId: string; haGroupId: string; status: string; epoch: number; observedAt: string }
  | GatewayResultError
> {
  const deps = dependencies(overrides);
  const companyDigest = gatewayCompanyDigest(input.companyId);
  const observedAt = validDate(new Date(input.observedAt), "observedAt");
  if (!Number.isSafeInteger(input.epoch) || input.epoch < 1) {
    return { code: "validation_failed" };
  }
  if (!["online", "offline", "draining"].includes(input.status)) {
    return { code: "validation_failed" };
  }
  return deps.db.$transaction(async (tx) => {
    const node = await tx.gatewayNode.findUnique({ where: { id: input.gatewayId } });
    if (!node) return { code: "gateway_not_found" };
    if (node.companyDigest !== companyDigest) return { code: "gateway_company_mismatch" };
    if (node.status === "revoked" || Number(node.epoch) > input.epoch) {
      return { code: "gateway_sequence_conflict" };
    }
    const publicEndpoint = publicGatewayEndpoint(input.endpoint);
    const publicHints = Array.isArray(input.endpointHints)
      ? [...new Set(input.endpointHints.map(publicGatewayEndpoint).filter((value): value is string => Boolean(value)))].sort()
      : [];
    await tx.gatewayNode.updateMany({
      where: { id: input.gatewayId, companyDigest },
      data: {
        status: input.status,
        epoch: input.epoch,
        lastSeenAt: observedAt,
        updatedAt: deps.now,
        ...(input.agentVersion?.trim() ? { agentVersion: input.agentVersion.trim().slice(0, 64) } : {}),
        ...(input.imageDigest?.trim() ? { imageDigest: input.imageDigest.trim().slice(0, 71) } : {}),
        ...(publicEndpoint ? { endpoint: publicEndpoint } : {}),
      },
    });
    await tx.gatewayHaGroup.updateMany({
      where: { id: String(node.haGroupId), companyDigest },
      data: {
        status: input.status === "online" ? "ready" : "degraded",
        updatedAt: deps.now,
        ...(publicHints.length > 0 ? { endpointHints: publicHints } : {}),
      },
    });
    return {
      gatewayId: input.gatewayId,
      haGroupId: String(node.haGroupId),
      status: input.status,
      epoch: input.epoch,
      observedAt: observedAt.toISOString(),
    };
  });
}

function publicGatewayEndpoint(value: string | undefined): string | null {
  if (!value || value.length > 1_024) return null;
  try {
    const parsed = new URL(value);
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:")
      || parsed.username
      || parsed.password
      || parsed.search
      || parsed.hash
      || parsed.pathname !== "/"
      || /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/u.test(parsed.hostname)
    ) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export async function recordGatewayInventory(
  input: GatewayInventoryInput,
  overrides?: Partial<LocalGatewayDependencies>,
): Promise<{ applied: number } | GatewayResultError> {
  const deps = dependencies(overrides);
  const companyDigest = gatewayCompanyDigest(input.companyId);
  const observedAt = validDate(new Date(input.observedAt), "observedAt");
  if (!Array.isArray(input.slots) || input.slots.length > 1_000) {
    return { code: "validation_failed" };
  }
  if (!Array.isArray(input.modelSites) || input.modelSites.length > 1_000) {
    return { code: "validation_failed" };
  }
  const credentials = input.credentials ?? [];
  if (!Array.isArray(credentials) || credentials.length > 10_000) {
    return { code: "validation_failed" };
  }
  return deps.db.$transaction(async (tx) => {
    const node = await tx.gatewayNode.findUnique({ where: { id: input.gatewayId } });
    if (!node) return { code: "gateway_not_found" };
    if (node.companyDigest !== companyDigest) return { code: "gateway_company_mismatch" };
    if (node.status === "revoked") return { code: "gateway_not_found" };
    const projectBindings = await tx.gatewayProjectBinding.findMany({
      where: {
        companyDigest,
        haGroupId: node.haGroupId,
        status: "active",
      },
    });
    const boundProjects = new Set(projectBindings.map((binding) => String(binding.projectDigest)));
    const seen = new Set<string>();
    for (const slot of input.slots) {
      const slotId = required(slot.slotId, "slotId");
      if (seen.has(slotId)) return { code: "validation_failed" };
      seen.add(slotId);
      if (!["healthy", "degraded", "offline"].includes(slot.health)
        || !["idle", "busy", "starting", "draining", "blocked"].includes(slot.lifecycle)
        || !Array.isArray(slot.pluginVersionRefs)
        || slot.pluginVersionRefs.length > 128
        || typeof slot.agentVersionRef !== "string"
        || !validWorkerImageMetadata(slot)) {
        return { code: "validation_failed" };
      }
      const slotDigest = gatewaySlotDigest(slotId);
      await tx.gatewayWorkerProjection.upsert({
        where: { haGroupId_slotDigest: { haGroupId: node.haGroupId, slotDigest } },
        create: {
          id: deps.createId(["gateway-worker-projection", String(node.haGroupId), slotDigest]),
          companyDigest,
          gatewayId: input.gatewayId,
          haGroupId: node.haGroupId,
          slotDigest,
          health: slot.health,
          lifecycle: slot.lifecycle,
          blockReason: null,
          taskDigest: null,
          agentRef: required(slot.agentVersionRef, "agentVersionRef"),
          modelRouteRef: null,
          projection: {
            pluginVersionRefs: slot.pluginVersionRefs.map((value) => required(value, "pluginVersionRef")),
            ...(slot.imageReference === undefined ? {} : {
              imageReference: slot.imageReference,
              imageDigest: slot.imageDigest,
              imageVersionId: slot.imageVersionId,
            }),
          },
          observedAt,
          createdAt: deps.now,
          updatedAt: deps.now,
        },
        update: {
          gatewayId: input.gatewayId,
          health: slot.health,
          lifecycle: slot.lifecycle,
          agentRef: required(slot.agentVersionRef, "agentVersionRef"),
          projection: {
            pluginVersionRefs: slot.pluginVersionRefs.map((value) => required(value, "pluginVersionRef")),
            ...(slot.imageReference === undefined ? {} : {
              imageReference: slot.imageReference,
              imageDigest: slot.imageDigest,
              imageVersionId: slot.imageVersionId,
            }),
          },
          observedAt,
          updatedAt: deps.now,
        },
      });
    }
    const seenSites = new Set<string>();
    const newestSiteProjection = await tx.gatewayModelSiteProjection.findFirst({
      where: {
        companyDigest,
        gatewayId: input.gatewayId,
        haGroupId: node.haGroupId,
      },
      orderBy: { observedAt: "desc" },
    });
    if (newestSiteProjection
      && new Date(String(newestSiteProjection.observedAt)).getTime() > observedAt.getTime()) {
      return { applied: input.slots.length };
    }
    for (const site of input.modelSites) {
      const siteDigest = /^[a-f0-9]{32}$/u.test(site.siteId) ? site.siteId : "";
      if (!siteDigest || seenSites.has(siteDigest)) return { code: "validation_failed" };
      seenSites.add(siteDigest);
      if (!["openai_responses", "anthropic_messages"].includes(site.protocol)
        || !["healthy", "degraded", "unavailable", "unknown"].includes(site.health)
        || !Number.isInteger(site.modelCount) || site.modelCount < 0 || site.modelCount > 1_000
        || !Array.isArray(site.models) || site.models.length !== site.modelCount
        || new Set(site.models).size !== site.models.length
        || site.models.some((model) => typeof model !== "string" || !model.trim() || model.length > 191)
        || !Number.isInteger(site.credentialVersion) || site.credentialVersion <= 0
        || !Number.isInteger(site.configVersion) || site.configVersion <= 0
        || !/^[a-f0-9]{32}$/u.test(site.scopeRef)) {
        return { code: "validation_failed" };
      }
      const endpointHost = required(site.endpointHost, "endpointHost", 255);
      if (/[/@?#]/u.test(endpointHost)) return { code: "validation_failed" };
      await tx.gatewayModelSiteProjection.upsert({
        where: { haGroupId_siteDigest: { haGroupId: node.haGroupId, siteDigest } },
        create: {
          id: deps.createId(["gateway-model-site-projection", String(node.haGroupId), siteDigest]),
          companyDigest,
          gatewayId: input.gatewayId,
          haGroupId: node.haGroupId,
          siteDigest,
          name: required(site.name, "name"),
          provider: required(site.provider, "provider", 64),
          protocol: site.protocol,
          endpointHost,
          modelCount: site.modelCount,
          models: site.models.map((model) => model.trim()),
          credentialVersion: site.credentialVersion,
          health: site.health,
          configVersion: site.configVersion,
          scopeRef: site.scopeRef,
          observedAt,
          createdAt: deps.now,
          updatedAt: deps.now,
        },
        update: {
          gatewayId: input.gatewayId,
          name: required(site.name, "name"),
          provider: required(site.provider, "provider", 64),
          protocol: site.protocol,
          endpointHost,
          modelCount: site.modelCount,
          models: site.models.map((model) => model.trim()),
          credentialVersion: site.credentialVersion,
          health: site.health,
          configVersion: site.configVersion,
          scopeRef: site.scopeRef,
          observedAt,
          updatedAt: deps.now,
        },
      });
    }
    await tx.gatewayModelSiteProjection.deleteMany({
      where: {
        companyDigest,
        gatewayId: input.gatewayId,
        haGroupId: node.haGroupId,
        ...(seenSites.size === 0 ? {} : { siteDigest: { notIn: [...seenSites] } }),
      },
    });
    const newestCredentialProjection = await tx.gatewayCredentialProjection.findFirst({
      where: {
        companyDigest,
        gatewayId: input.gatewayId,
        haGroupId: node.haGroupId,
      },
      orderBy: { observedAt: "desc" },
    });
    if (newestCredentialProjection
      && new Date(String(newestCredentialProjection.observedAt)).getTime() > observedAt.getTime()) {
      return { applied: input.slots.length + input.modelSites.length };
    }
    const seenCredentials = new Set<string>();
    for (const rawCredential of credentials) {
      if (!isGatewayInventoryCredential(rawCredential)) return { code: "validation_failed" };
      const credential = rawCredential;
      if (!boundProjects.has(credential.projectId)
        || !/^[a-f0-9]{32}$/u.test(credential.projectId)
        || !/^[A-Z_][A-Z0-9_]{0,190}$/u.test(credential.name)
        || !Number.isInteger(credential.version) || credential.version <= 0
        || !/^[a-f0-9]{32}$/u.test(credential.scopeRef)
        || !["database", "git", "license", "mcp", "other"].includes(credential.purpose)
        || !["configured", "missing", "rotation_required", "revoked"].includes(credential.status)) {
        return { code: "validation_failed" };
      }
      const key = `${credential.projectId}\0${credential.name}`;
      if (seenCredentials.has(key)) return { code: "validation_failed" };
      seenCredentials.add(key);
      const lastUsedAt = credential.lastUsedAt === null
        ? null
        : validDate(new Date(credential.lastUsedAt), "lastUsedAt");
      await tx.gatewayCredentialProjection.upsert({
        where: {
          haGroupId_projectDigest_name: {
            haGroupId: node.haGroupId,
            projectDigest: credential.projectId,
            name: credential.name,
          },
        },
        create: {
          id: deps.createId(["gateway-credential-projection", String(node.haGroupId), credential.projectId, credential.name]),
          companyDigest,
          gatewayId: input.gatewayId,
          haGroupId: node.haGroupId,
          projectDigest: credential.projectId,
          name: credential.name,
          purpose: credential.purpose,
          credentialVersion: credential.version,
          status: credential.status,
          scopeRef: credential.scopeRef,
          lastUsedAt,
          observedAt,
          createdAt: deps.now,
          updatedAt: deps.now,
        },
        update: {
          gatewayId: input.gatewayId,
          purpose: credential.purpose,
          credentialVersion: credential.version,
          status: credential.status,
          scopeRef: credential.scopeRef,
          lastUsedAt,
          observedAt,
          updatedAt: deps.now,
        },
      });
    }
    await tx.gatewayCredentialProjection.deleteMany({
      where: {
        companyDigest,
        gatewayId: input.gatewayId,
        haGroupId: node.haGroupId,
        ...(seenCredentials.size === 0 ? {} : {
          NOT: {
            OR: [...seenCredentials].map((key) => {
              const [projectDigest, name] = key.split("\0");
              return { projectDigest, name };
            }),
          },
        }),
      },
    });
    return { applied: input.slots.length + input.modelSites.length + credentials.length };
  });
}

export async function bindGatewayProject(
  input: {
    gatewayId: string;
    companyId: string;
    projectId: string;
    actorId: string;
    now: Date;
  },
  overrides?: Partial<LocalGatewayDependencies>,
): Promise<
  | { projectId: string; haGroupId: string; status: "active"; configVersion: number }
  | GatewayResultError
> {
  const deps = dependencies(overrides);
  const companyDigest = gatewayCompanyDigest(input.companyId);
  const projectDigest = gatewayProjectDigest(input.projectId);
  const actorDigest = digest(["gateway-actor", required(input.actorId, "actorId", 64)]);
  const now = validDate(input.now, "now");
  return deps.db.$transaction(async (tx) => {
    const node = await tx.gatewayNode.findUnique({ where: { id: input.gatewayId } });
    if (!node || node.status === "revoked") return { code: "gateway_not_found" };
    if (node.companyDigest !== companyDigest) return { code: "gateway_company_mismatch" };
    const activeBindings = await tx.gatewayProjectBinding.findMany({
      where: { projectDigest, status: "active" },
      take: 10,
    });
    if (activeBindings.some((binding) => binding.companyDigest !== companyDigest)) {
      return { code: "gateway_company_mismatch" };
    }
    if (activeBindings.length > 1) return { code: "gateway_project_binding_ambiguous" };
    const previous = activeBindings[0] ?? null;
    const id = deps.createId(["gateway-project-binding", companyDigest, projectDigest, String(node.haGroupId)]);
    const existing = await tx.gatewayProjectBinding.findUnique({ where: { id } });
    if (previous && String(previous.haGroupId) === String(node.haGroupId)) {
      return {
        projectId: input.projectId,
        haGroupId: String(node.haGroupId),
        status: "active" as const,
        configVersion: Number(previous.configVersion),
      };
    }
    if (previous) {
      const activeIntents = await tx.gatewayTaskIntent.count({
        where: {
          projectDigest,
          status: { in: ["ready", "dispatched"] },
        },
      });
      if (activeIntents > 0) return { code: "gateway_project_has_active_tasks" };
      await tx.gatewayProjectBinding.updateMany({
        where: { id: previous.id, status: "active" },
        data: {
          status: "inactive",
          configVersion: { increment: 1 },
          updatedAt: now,
        },
      });
    }
    if (existing) {
      await tx.gatewayProjectBinding.updateMany({
        where: { id: existing.id },
        data: {
          status: "active",
          configVersion: { increment: 1 },
          updatedAt: now,
        },
      });
      return {
        projectId: input.projectId,
        haGroupId: String(node.haGroupId),
        status: "active" as const,
        configVersion: Number(existing.configVersion) + 1,
      };
    }
    await tx.gatewayProjectBinding.create({
      data: {
        id,
        companyDigest,
        projectDigest,
        haGroupId: node.haGroupId,
        status: "active",
        configVersion: 1,
        createdByDigest: actorDigest,
        createdAt: now,
        updatedAt: now,
      },
    });
    return {
      projectId: input.projectId,
      haGroupId: String(node.haGroupId),
      status: "active" as const,
      configVersion: 1,
    };
  });
}

export async function readGatewayProjectBinding(
  input: { companyId: string; projectId: string },
  overrides?: Partial<LocalGatewayDependencies>,
): Promise<
  | {
      projectId: string;
      gatewayGroupId: string;
      displayName: string;
      status: "active";
      configVersion: number;
      updatedAt: string;
    }
  | null
  | GatewayResultError
> {
  const deps = dependencies(overrides);
  const companyDigest = gatewayCompanyDigest(input.companyId);
  const projectDigest = gatewayProjectDigest(input.projectId);
  return deps.db.$transaction(async (tx) => {
    const bindings = await tx.gatewayProjectBinding.findMany({
      where: { projectDigest, status: "active" },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      take: 10,
    });
    if (bindings.length === 0) return null;
    if (bindings.some((binding) => binding.companyDigest !== companyDigest)) {
      return { code: "gateway_company_mismatch" };
    }
    if (bindings.length > 1) return { code: "gateway_project_binding_ambiguous" };
    const binding = bindings[0]!;
    const group = await tx.gatewayHaGroup.findUnique({ where: { id: binding.haGroupId } });
    if (!group || group.companyDigest !== companyDigest || group.archivedAt) {
      return { code: "gateway_not_found" };
    }
    return {
      projectId: input.projectId,
      gatewayGroupId: String(group.id),
      displayName: String(group.displayName),
      status: "active" as const,
      configVersion: Number(binding.configVersion),
      updatedAt: dateString(binding.updatedAt),
    };
  });
}

export async function unbindGatewayProject(
  input: { companyId: string; projectId: string; actorId: string; now: Date },
  overrides?: Partial<LocalGatewayDependencies>,
): Promise<
  | { projectId: string; status: "inactive"; configVersion: number }
  | GatewayResultError
> {
  const deps = dependencies(overrides);
  const companyDigest = gatewayCompanyDigest(input.companyId);
  const projectDigest = gatewayProjectDigest(input.projectId);
  const now = validDate(input.now, "now");
  return deps.db.$transaction(async (tx) => {
    const bindings = await tx.gatewayProjectBinding.findMany({
      where: { projectDigest, status: "active" },
      take: 10,
    });
    if (bindings.length === 0) return { code: "gateway_project_not_bound" };
    if (bindings.some((binding) => binding.companyDigest !== companyDigest)) {
      return { code: "gateway_company_mismatch" };
    }
    if (bindings.length > 1) return { code: "gateway_project_binding_ambiguous" };
    const activeIntents = await tx.gatewayTaskIntent.count({
      where: {
        projectDigest,
        status: { in: ["ready", "dispatched"] },
      },
    });
    if (activeIntents > 0) return { code: "gateway_project_has_active_tasks" };
    const binding = bindings[0]!;
    const updated = await tx.gatewayProjectBinding.updateMany({
      where: { id: binding.id, status: "active" },
      data: {
        status: "inactive",
        configVersion: { increment: 1 },
        updatedAt: now,
      },
    });
    if (updated.count !== 1) return { code: "gateway_company_mismatch" };
    return {
      projectId: input.projectId,
      status: "inactive" as const,
      configVersion: Number(binding.configVersion) + 1,
    };
  });
}

export async function appendPlatformOutboxEvent(
  tx: GatewayTx,
  event: {
    id: string;
    eventInboxId?: string;
    haGroupId?: string;
    companyDigest: string;
    topic: string;
    idempotencyKey: string;
    payload: unknown;
    availableAt: Date;
  },
): Promise<void> {
  await tx.gatewayPlatformOutbox.create({
    data: {
      id: required(event.id, "id", 32),
      eventInboxId: event.eventInboxId ?? null,
      haGroupId: event.haGroupId ?? null,
      companyDigest: required(event.companyDigest, "companyDigest", 32),
      topic: required(event.topic, "topic", 96),
      idempotencyKey: required(event.idempotencyKey, "idempotencyKey"),
      payload: event.payload,
      attempts: 0,
      availableAt: validDate(event.availableAt, "availableAt"),
      claimedAt: null,
      claimToken: null,
      claimExpiresAt: null,
      publishedAt: null,
      lastError: null,
      createdAt: event.availableAt,
    },
  });
}

export async function flushPlatformOutbox(
  limit: number,
  overrides?: Partial<LocalGatewayDependencies>,
): Promise<{ sent: number; failed: number }> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) throw new Error("limit is invalid");
  const deps = dependencies(overrides);
  const send = deps.send;
  const now = deps.now;
  const rows: Array<JsonRecord & { claimToken: string }> = [];
  for (let claimed = 0; claimed < limit; claimed += 1) {
    const row = await deps.db.$transaction(async (tx) => {
      const candidates = await tx.gatewayPlatformOutbox.findMany({
        where: {
          publishedAt: null,
          availableAt: { lte: now },
          OR: [{ claimToken: null }, { claimExpiresAt: { lte: now } }],
        },
        orderBy: [{ availableAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
        take: limit,
      });
      for (const candidate of candidates) {
        const claimToken = createHash("sha256")
          .update([String(candidate.id), now.toISOString(), randomBytes(16).toString("hex")].join("\0"))
          .digest("hex");
        const result = await tx.gatewayPlatformOutbox.updateMany({
          where: {
            id: candidate.id,
            publishedAt: null,
            OR: [{ claimToken: null }, { claimExpiresAt: { lte: now } }],
          },
          data: {
            claimedAt: now,
            claimToken,
            claimExpiresAt: new Date(now.getTime() + 60_000),
          },
        });
        if (result.count === 1) return { ...candidate, claimToken };
      }
      return null;
    });
    if (!row) break;
    rows.push(row);
  }
  let sent = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      if (!send) throw new Error("gateway_outbox_sender_not_configured");
      await send({
        id: String(row.id),
        topic: String(row.topic),
        idempotencyKey: String(row.idempotencyKey),
        payload: row.payload,
        attempts: Number(row.attempts ?? 0),
      });
      const updated = await deps.db.$transaction(async (tx) => tx.gatewayPlatformOutbox.updateMany({
        where: { id: row.id, publishedAt: null, claimToken: row.claimToken },
        data: {
          publishedAt: now,
          claimedAt: null,
          claimToken: null,
          claimExpiresAt: null,
          lastError: null,
        },
      }));
      if (updated.count === 1) sent += 1;
    } catch (error) {
      failed += 1;
      await deps.db.$transaction(async (tx) => tx.gatewayPlatformOutbox.updateMany({
          where: { id: row.id, publishedAt: null, claimToken: row.claimToken },
          data: {
            attempts: { increment: 1 },
            availableAt: new Date(now.getTime() + Math.min(2 ** (Number(row.attempts ?? 0) + 1) * 1_000, 300_000)),
            claimedAt: null,
            claimToken: null,
            claimExpiresAt: null,
            lastError: !send
              ? "gateway_outbox_sender_not_configured"
              : "gateway_outbox_delivery_failed",
          },
        })).catch(() => undefined);
    }
  }
  return { sent, failed };
}

export async function listGatewayTaskIntents(
  input: { gatewayId: string; companyId: string; now: Date },
  overrides?: Partial<LocalGatewayDependencies>,
): Promise<GatewayTaskIntent[]> {
  const deps = dependencies(overrides);
  const companyDigest = gatewayCompanyDigest(input.companyId);
  const now = validDate(input.now, "now");
  return deps.db.$transaction(async (tx) => {
    const node = await tx.gatewayNode.findUnique({ where: { id: input.gatewayId } });
    if (!node || node.companyDigest !== companyDigest || node.status === "revoked") {
      throw Object.assign(new Error("Gateway is unavailable"), { code: "gateway_not_found" });
    }
    const rows = await tx.gatewayTaskIntent.findMany({
      where: {
        companyDigest,
        haGroupId: node.haGroupId,
        status: "ready",
        availableAt: { lte: now },
      },
      orderBy: [{ priority: "desc" }, { availableAt: "asc" }, { id: "asc" }],
      take: 100,
    });
    return rows.map((row) => gatewayTaskIntentSchema.parse(row.intentSnapshot));
  });
}

export type GatewayExecutionAssignmentUnavailableCode =
  | "gateway_execution_assignment_not_found"
  | "gateway_execution_assignment_pending";

/**
 * 平台侧可核验的执行 assignment 事实。
 *
 * 只允许使用既有 GatewayTaskIntent / LoopRun / LoopNodeRun / LoopNodeAttempt /
 * AgentRun 的真实标识；任一环节缺失都返回稳定错误码，绝不补造 Loop 节点或
 * Attempt 标识。prompt 与 executionContext 由 apps/web 查询处理器用冻结的
 * 节点定义组装成 shared 的 GatewayExecutionAssignment。
 */
export interface GatewayExecutionAssignmentSource {
  taskId: string;
  projectId: string;
  projectSlug: string;
  taskShortId: string;
  agentRunId: string;
  loopRunId: string;
  loopNodeRunId: string;
  loopNodeAttemptId: string;
  attemptNo: number;
  leaseGeneration: number;
  acceptedThroughSequence: number;
  credentialRequirements: GatewayTaskIntent["credentialRequirements"];
  modelPolicy: GatewayTaskIntent["modelPolicy"];
  workflowVersionRef: string;
  pluginVersionRefs: string[];
  bindingSnapshot: unknown;
  executionSnapshot: unknown;
  grantSnapshot: unknown;
  task: {
    id: string;
    title: string;
    description: string;
    contentMarkdown: string;
    taskBranch: string | null;
    taskNumber: number | null;
    shortId: string;
    createdAt: Date;
    project: { productionBranch: string | null; stagingBranch: string | null } | null;
  };
  node: {
    key: string;
    label: string;
    promptTemplate: string;
    requiredCapabilities: string[];
  };
  inputSnapshot: unknown;
}

export async function readGatewayExecutionAssignment(
  input: { gatewayId: string; companyId: string; taskId: string },
  overrides?: Partial<LocalGatewayDependencies>,
): Promise<GatewayExecutionAssignmentSource | { code: GatewayExecutionAssignmentUnavailableCode }> {
  const deps = dependencies(overrides);
  const companyDigest = gatewayCompanyDigest(input.companyId);
  const taskDigest = gatewayTaskDigest(input.taskId);
  return deps.db.$transaction(async (tx) => {
    const gatewayNode = await tx.gatewayNode.findUnique({ where: { id: input.gatewayId } });
    if (!gatewayNode || gatewayNode.companyDigest !== companyDigest || gatewayNode.status === "revoked") {
      throw Object.assign(new Error("Gateway is unavailable"), { code: "gateway_not_found" });
    }
    // 同一 Task 在平台只允许一个归属该 HA 组的意图；跨公司/跨租户一律当作不存在。
    const intentRow = await tx.gatewayTaskIntent.findUnique({
      where: { taskDigest_haGroupId: { taskDigest, haGroupId: gatewayNode.haGroupId } },
    });
    if (!intentRow
      || intentRow.companyDigest !== companyDigest
      || intentRow.taskDigest !== taskDigest
      || !["ready", "dispatched"].includes(String(intentRow.status))) {
      return { code: "gateway_execution_assignment_not_found" as const };
    }
    const intent = gatewayTaskIntentSchema.safeParse(intentRow.intentSnapshot);
    if (!intent.success
      || intent.data.taskId !== input.taskId
      || intent.data.haGroupId !== gatewayNode.haGroupId) {
      return { code: "gateway_execution_assignment_not_found" as const };
    }
    const run = await tx.loopRun.findUnique({ where: { id: intent.data.loopRunId } });
    if (!run
      || run.projectId !== intent.data.projectId
      || run.taskId !== input.taskId
      || !run.loopVersionId) {
      return { code: "gateway_execution_assignment_not_found" as const };
    }
    if (!["pending", "running", "waiting", "waiting_approval", "paused"].includes(String(run.status))) {
      return { code: "gateway_execution_assignment_not_found" as const };
    }
    // 平台尚未激活网关执行的节点前，没有真实的 LoopNodeAttempt/AgentRun 可下发。
    const nodeRun = await tx.loopNodeRun.findFirst({
      where: { loopRunId: run.id, status: "running" },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    if (!nodeRun) return { code: "gateway_execution_assignment_pending" as const };
    const attempt = await tx.loopNodeAttempt.findFirst({
      where: { loopNodeRunId: nodeRun.id, status: "running", agentRunId: { not: null } },
      orderBy: [{ attempt: "desc" }],
    });
    if (!attempt || typeof attempt.agentRunId !== "string" || !attempt.agentRunId.trim()) {
      return { code: "gateway_execution_assignment_pending" as const };
    }
    const agentRun = await tx.agentRun.findUnique({ where: { id: attempt.agentRunId } });
    if (!agentRun
      || agentRun.loopRunId !== run.id
      || agentRun.loopNodeRunId !== nodeRun.id
      || agentRun.attempt !== attempt.attempt
      || !["queued", "claimed", "starting", "running", "waiting_approval"].includes(String(agentRun.status))) {
      return { code: "gateway_execution_assignment_pending" as const };
    }
    const attemptNo = Number(attempt.attempt);
    if (!Number.isInteger(attemptNo) || attemptNo < 1) {
      return { code: "gateway_execution_assignment_pending" as const };
    }
    const loopVersion = await tx.loopVersion.findUnique({ where: { id: run.loopVersionId } });
    const graph = loopVersion ? tryParsePublishedLoopGraph(loopVersion.graph) : null;
    const nodeDefinition = graph?.nodes.find((candidate) => candidate.key === nodeRun.nodeKey) ?? null;
    if (!nodeDefinition || !isGatewayExecutableNode(nodeDefinition)) {
      return { code: "gateway_execution_assignment_not_found" as const };
    }
    const task = await tx.task.findUnique({ where: { id: input.taskId } });
    if (!task || task.projectId !== intent.data.projectId) {
      return { code: "gateway_execution_assignment_not_found" as const };
    }
    const project = await tx.project.findUnique({ where: { id: intent.data.projectId } });
    return {
      taskId: input.taskId,
      projectId: intent.data.projectId,
      projectSlug: intent.data.projectSlug,
      taskShortId: intent.data.taskShortId,
      agentRunId: String(agentRun.id),
      loopRunId: String(run.id),
      loopNodeRunId: String(nodeRun.id),
      loopNodeAttemptId: String(attempt.id),
      attemptNo,
      leaseGeneration: nonNegativeInteger(agentRun.leaseGeneration),
      acceptedThroughSequence: nonNegativeInteger(agentRun.lastEventSequence),
      credentialRequirements: intent.data.credentialRequirements.map((requirement) => ({ ...requirement })),
      modelPolicy: { ...intent.data.modelPolicy },
      workflowVersionRef: intent.data.workflowVersionRef,
      pluginVersionRefs: [...intent.data.pluginVersionRefs],
      bindingSnapshot: run.bindingSnapshot,
      executionSnapshot: run.executionSnapshot,
      grantSnapshot: run.grantSnapshot,
      task: {
        id: String(task.id),
        title: typeof task.title === "string" ? task.title : "",
        description: typeof task.description === "string" ? task.description : "",
        contentMarkdown: typeof task.contentMarkdown === "string" ? task.contentMarkdown : "",
        taskBranch: typeof task.taskBranch === "string" && task.taskBranch.trim() ? task.taskBranch : null,
        taskNumber: typeof task.taskNumber === "number" ? task.taskNumber : null,
        shortId: typeof task.shortId === "string" ? task.shortId : intent.data.taskShortId,
        createdAt: task.createdAt instanceof Date ? task.createdAt : new Date(String(task.createdAt)),
        project: project
          ? {
              productionBranch: typeof project.productionBranch === "string" ? project.productionBranch : null,
              stagingBranch: typeof project.stagingBranch === "string" ? project.stagingBranch : null,
            }
          : null,
      },
      node: {
        key: nodeDefinition.key,
        label: nodeDefinition.label,
        promptTemplate: nodeDefinition.promptTemplate ?? "",
        requiredCapabilities: Array.isArray(nodeDefinition.requiredCapabilities)
          ? nodeDefinition.requiredCapabilities.filter((value): value is string => typeof value === "string")
          : [],
      },
      inputSnapshot: nodeRun.inputSnapshot,
    };
  });
}

function tryParsePublishedLoopGraph(value: unknown): ReturnType<typeof parsePublishedLoopGraph> | null {
  try {
    return parsePublishedLoopGraph(value);
  } catch {
    return null;
  }
}

type GatewayExecutableNode = {
  key: string;
  label: string;
  promptTemplate?: string;
  requiredCapabilities?: readonly string[];
};

/**
 * 网关 assignment 只能指向真正需要机器执行的节点；其余节点（start/end/
 * condition/human_gate）没有可下发的 Agent 执行身份。
 */
function isGatewayExecutableNode(value: unknown): value is GatewayExecutableNode {
  if (!value || typeof value !== "object") return false;
  const node = value as Record<string, unknown>;
  if (typeof node.key !== "string" || typeof node.label !== "string") return false;
  if (node.type === "agent_action") return true;
  return node.type === "platform_action" && node.executionTarget === "worker";
}

function nonNegativeInteger(value: unknown): number {
  const number = Number(value ?? 0);
  return Number.isInteger(number) && number >= 0 ? number : 0;
}

export async function listGatewayBoundProjects(input: {
  gatewayId: string;
  companyId: string;
}, overrides?: Partial<LocalGatewayDependencies>): Promise<Array<{
  projectId: string;
  name: string;
  configVersion: number;
  credentialRequirements: GatewayCredentialRequirement[];
}>> {
  const deps = dependencies(overrides);
  const companyDigest = gatewayCompanyDigest(input.companyId);
  return deps.db.$transaction(async (tx) => {
    const node = await tx.gatewayNode.findUnique({ where: { id: input.gatewayId } });
    if (!node || node.companyDigest !== companyDigest || node.status === "revoked") {
      throw Object.assign(new Error("Gateway is unavailable"), { code: "gateway_not_found" });
    }
    const bindings = await tx.gatewayProjectBinding.findMany({
      where: { companyDigest, haGroupId: node.haGroupId, status: "active" },
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      take: 10_000,
    });
    const projects = await tx.project.findMany({
      where: { companyId: input.companyId },
      select: { id: true, name: true, environmentConfiguration: true },
    });
    const projectsByDigest = new Map(projects.map((project) => [
      gatewayProjectDigest(String(project.id)),
      project,
    ]));
    return bindings.flatMap((binding) => {
      const project = projectsByDigest.get(String(binding.projectDigest));
      if (!project) return [];
      return [{
        projectId: String(project.id),
        name: String(project.name),
        configVersion: Number(binding.configVersion),
        credentialRequirements: projectCredentialRequirements(project.environmentConfiguration),
      }];
    });
  });
}

export async function listGatewayModelSiteProjections(input: {
  companyId: string;
  gatewayId?: string;
  gatewayGroupId?: string;
}, overrides?: Partial<LocalGatewayDependencies>): Promise<Array<{
  siteId: string;
  scopeRef: string;
  name: string;
  provider: string;
  protocol: "openai_responses" | "anthropic_messages";
  health: "healthy" | "degraded" | "unavailable" | "unknown";
  models: string[];
  configVersion: number;
}>> {
  const deps = dependencies(overrides);
  const companyDigest = gatewayCompanyDigest(input.companyId);
  const gatewayId = input.gatewayGroupId ? undefined : required(input.gatewayId ?? "", "gatewayId", 32);
  return deps.db.$transaction(async (tx) => {
    let haGroupId = input.gatewayGroupId;
    if (gatewayId) {
      const node = await tx.gatewayNode.findUnique({ where: { id: gatewayId } });
      if (!node || node.companyDigest !== companyDigest || node.status === "revoked") {
        throw Object.assign(new Error("Gateway is unavailable"), { code: "gateway_not_found" });
      }
      haGroupId = String(node.haGroupId);
    }
    if (!haGroupId || !/^[a-f0-9]{32}$/u.test(haGroupId)) {
      throw Object.assign(new Error("Gateway group is unavailable"), { code: "gateway_not_found" });
    }
    const group = await tx.gatewayHaGroup.findUnique({ where: { id: haGroupId } });
    if (!group || group.companyDigest !== companyDigest || group.archivedAt) {
      throw Object.assign(new Error("Gateway group is unavailable"), { code: "gateway_not_found" });
    }
    const rows = await tx.gatewayModelSiteProjection.findMany({
      where: {
        companyDigest,
        haGroupId,
      },
      orderBy: [{ observedAt: "desc" }, { id: "asc" }],
      take: 1_000,
    });
    return rows.flatMap((row) => {
      const models = Array.isArray(row.models) ? row.models.filter((model): model is string => (
        typeof model === "string" && Boolean(model.trim()) && model.length <= 191
      )) : [];
      if (row.health === "revoked" || models.length === 0) return [];
      return [{
        siteId: String(row.siteDigest),
        scopeRef: String(row.scopeRef),
        name: String(row.name),
        provider: String(row.provider),
        protocol: gatewayInventoryProtocol(row.protocol),
        health: gatewayInventoryHealth(row.health),
        models,
        configVersion: Number(row.configVersion),
      }];
    });
  });
}

function gatewayInventoryProtocol(value: unknown): "openai_responses" | "anthropic_messages" {
  return value === "anthropic_messages" ? "anthropic_messages" : "openai_responses";
}

function gatewayInventoryHealth(value: unknown): "healthy" | "degraded" | "unavailable" | "unknown" {
  return value === "healthy" || value === "degraded" || value === "unavailable" ? value : "unknown";
}

function projectCredentialRequirements(value: unknown): GatewayCredentialRequirement[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const entries = Reflect.get(value, "entries");
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const parsed = gatewayCredentialRequirementSchema.safeParse({
      name: Reflect.get(entry, "name"),
      purpose: credentialPurpose(Reflect.get(entry, "purpose")),
      executionTargets: Reflect.get(entry, "executionTargets"),
      status: Reflect.get(entry, "sourceType") === "humanthread"
        ? Reflect.get(entry, "status") === "configured" ? "configured" : "missing"
        : Reflect.get(entry, "status"),
      revision: Reflect.get(entry, "revision"),
      sourceType: Reflect.get(entry, "sourceType"),
      reference: Reflect.get(entry, "reference"),
    });
    return parsed.success && parsed.data.sourceType === "humanthread" ? [parsed.data] : [];
  });
}

function credentialPurpose(value: unknown): GatewayCredentialRequirement["purpose"] | null {
  if (value === "database" || value === "git" || value === "license" || value === "mcp" || value === "other") {
    return value;
  }
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized.includes("git") || normalized.includes("仓库") || normalized.includes("代码")) return "git";
  if (normalized.includes("database") || normalized.includes("数据库") || normalized.includes("db_")) return "database";
  if (normalized.includes("license") || normalized.includes("许可证")) return "license";
  if (normalized.includes("mcp")) return "mcp";
  return "other";
}

export interface GatewayTaskIntentClaim {
  taskId: string;
  projectId: string;
  projectSlug: string;
  loopRunId: string;
  budgetVersion: number;
  budgetLimitMicroUsd?: number | undefined;
  modelRouteRef: string;
  modelPolicy: GatewayTaskIntent["modelPolicy"];
  workflowVersionRef: string;
  pluginVersionRefs: string[];
  credentialRequirements: GatewayTaskIntent["credentialRequirements"];
  taskShortId: string;
  priority: number;
  dueAt?: string | undefined;
  idempotencyKey: string;
  status: "dispatched";
  claimedGatewayId: string;
  claimedAt: string;
}

export interface CreateGatewayTaskIntentInput {
  companyId: string;
  projectId: string;
  taskId: string;
  projectSlug: string;
  loopRunId: string;
  budgetVersion: number;
  budgetLimitMicroUsd: number;
  modelRouteRef: string;
  modelPolicy: GatewayTaskIntent["modelPolicy"];
  workflowVersionRef: string;
  pluginVersionRefs: string[];
  credentialRequirements: GatewayTaskIntent["credentialRequirements"];
  taskShortId: string;
  priority: number;
  dueAt?: string;
  idempotencyKey: string;
  now: Date;
}

export interface CreateGatewayTaskIntentSuccess {
  taskId: string;
  haGroupId: string;
  status: string;
  created: boolean;
}

export async function createGatewayTaskIntent(
  input: CreateGatewayTaskIntentInput,
  overrides?: Partial<LocalGatewayDependencies>,
): Promise<CreateGatewayTaskIntentSuccess | GatewayResultError> {
  const deps = dependencies(overrides);
  const companyDigest = gatewayCompanyDigest(input.companyId);
  const projectDigest = gatewayProjectDigest(input.projectId);
  const taskDigest = gatewayTaskDigest(input.taskId);
  const now = validDate(input.now, "now");
  const snapshot = gatewayTaskIntentSchema.parse({
    taskId: input.taskId,
    projectId: input.projectId,
    projectSlug: input.projectSlug,
    loopRunId: input.loopRunId,
    haGroupId: "0".repeat(32),
    budgetVersion: input.budgetVersion,
    budgetLimitMicroUsd: input.budgetLimitMicroUsd ?? 0,
    modelRouteRef: input.modelRouteRef,
    modelPolicy: input.modelPolicy,
    workflowVersionRef: input.workflowVersionRef,
    pluginVersionRefs: input.pluginVersionRefs,
    credentialRequirements: input.credentialRequirements,
    taskShortId: input.taskShortId,
    priority: input.priority,
    ...(input.dueAt === undefined ? {} : { dueAt: input.dueAt }),
    idempotencyKey: input.idempotencyKey,
  });

  return deps.db.$transaction(async (tx) => {
    const activeBindings = await tx.gatewayProjectBinding.findMany({
      where: { projectDigest, status: "active" },
      take: 10,
    });
    if (activeBindings.length === 0) return { code: "gateway_project_not_bound" };
    if (activeBindings.some((binding) => binding.companyDigest !== companyDigest)) {
      return { code: "gateway_company_mismatch" };
    }
    const companyBindings = activeBindings.filter((binding) => binding.companyDigest === companyDigest);
    if (companyBindings.length === 0) return { code: "gateway_project_not_bound" };
    if (companyBindings.length > 1) return { code: "gateway_project_binding_ambiguous" };
    const binding = companyBindings[0]!;
    const haGroupId = String(binding.haGroupId);
    const task = await tx.task.findFirst({
      where: { id: input.taskId, projectId: input.projectId },
    });
    if (!task) return { code: "gateway_intent_not_found" };
    const intent = gatewayTaskIntentSchema.parse({ ...snapshot, haGroupId });
    const existing = await tx.gatewayTaskIntent.findUnique({
      where: { taskDigest_haGroupId: { taskDigest, haGroupId } },
    });
    if (existing) {
      if (canonicalJson(existing.intentSnapshot) !== canonicalJson(intent)) {
        return { code: "gateway_intent_conflict" };
      }
      return {
        taskId: input.taskId,
        haGroupId,
        status: String(existing.status),
        created: false,
      };
    }
    if (intent.modelPolicy.siteId !== undefined) {
      const { siteId, provider, model } = intent.modelPolicy;
      const group = await tx.gatewayHaGroup.findUnique({ where: { id: haGroupId } });
      const site = group?.companyDigest === companyDigest && !group.archivedAt
        ? await tx.gatewayModelSiteProjection.findFirst({
          where: { companyDigest, haGroupId, siteDigest: siteId, provider, health: "healthy" },
          select: { models: true },
        }) : null;
      if (!Array.isArray(site?.models) || !site.models.includes(model)) {
        return { code: "gateway_execution_model_route_unavailable" };
      }
    }
    const row = await tx.gatewayTaskIntent.create({
      data: {
        id: deps.createId(["gateway-task-intent", companyDigest, haGroupId, taskDigest]),
        companyDigest,
        haGroupId,
        projectDigest,
        taskDigest,
        status: "ready",
        priority: intent.priority,
        intentSnapshot: intent,
        availableAt: now,
        claimedAt: null,
        completedAt: null,
        createdAt: now,
        updatedAt: now,
      },
    });
    return {
      taskId: input.taskId,
      haGroupId,
      status: String(row.status),
      created: true,
    };
  });
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as JsonRecord;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export async function claimGatewayTaskIntent(
  input: { gatewayId: string; companyId: string; taskId: string; now: Date },
  overrides?: Partial<LocalGatewayDependencies>,
): Promise<GatewayTaskIntentClaim | GatewayResultError> {
  const deps = dependencies(overrides);
  const companyDigest = gatewayCompanyDigest(input.companyId);
  const taskDigest = gatewayTaskDigest(input.taskId);
  const now = validDate(input.now, "now");
  return deps.db.$transaction(async (tx) => {
    const node = await tx.gatewayNode.findUnique({ where: { id: input.gatewayId } });
    if (!node || node.companyDigest !== companyDigest || node.status === "revoked") {
      return { code: "gateway_not_found" };
    }
    const intent = await tx.gatewayTaskIntent.findUnique({
      where: { taskDigest_haGroupId: { taskDigest, haGroupId: node.haGroupId } },
    });
    if (!intent || intent.companyDigest !== companyDigest
      || new Date(intent.availableAt as string | number | Date) > now
      || (intent.status !== "ready" && intent.status !== "dispatched")) {
      return { code: "gateway_intent_not_found" };
    }
    const parsedIntent = gatewayTaskIntentSchema.safeParse(intent.intentSnapshot);
    if (!parsedIntent.success) {
      return { code: "gateway_intent_not_found" };
    }
    const projectBinding = (await tx.gatewayProjectBinding.findMany({
      where: { projectDigest: intent.projectDigest, haGroupId: node.haGroupId },
      take: 10,
    })).find((binding) => (
      binding.companyDigest === companyDigest
      && binding.status === "active"
    )) ?? null;
    if (!projectBinding || projectBinding.companyDigest !== companyDigest || projectBinding.status !== "active") {
      return { code: "gateway_project_not_bound" };
    }
    if (intent.status === "ready") {
      const claimed = await tx.gatewayTaskIntent.updateMany({
        where: { id: intent.id, status: "ready", claimedAt: null, claimedGatewayId: null },
        data: { status: "dispatched", claimedAt: now, claimedGatewayId: input.gatewayId, updatedAt: now },
      });
      if (claimed.count !== 1) return { code: "gateway_intent_not_found" };
    } else if (intent.claimedGatewayId !== input.gatewayId) {
      return { code: "gateway_intent_not_found" };
    }
    const claimedIntent = parsedIntent.data;
    return {
      ...claimedIntent,
      status: "dispatched" as const,
      claimedGatewayId: input.gatewayId,
      claimedAt: (intent.claimedAt instanceof Date ? intent.claimedAt : now).toISOString(),
      ...(claimedIntent.dueAt === undefined ? {} : { dueAt: claimedIntent.dueAt }),
    };
  });
}

export async function completeGatewayTaskIntent(
  input: {
    gatewayId: string;
    companyId: string;
    taskId: string;
    outcome: "succeeded" | "failed" | "cancelled";
    now: Date;
  },
  overrides?: Partial<LocalGatewayDependencies>,
): Promise<{ taskId: string; status: "completed" | "failed" | "cancelled"; completedAt: string } | GatewayResultError> {
  const deps = dependencies(overrides);
  const companyDigest = gatewayCompanyDigest(input.companyId);
  const taskDigest = gatewayTaskDigest(input.taskId);
  const now = validDate(input.now, "now");
  return deps.db.$transaction(async (tx) => {
    const node = await tx.gatewayNode.findUnique({ where: { id: input.gatewayId } });
    if (!node || node.companyDigest !== companyDigest || node.status === "revoked") {
      return { code: "gateway_not_found" };
    }
    const intent = await tx.gatewayTaskIntent.findUnique({
      where: { taskDigest_haGroupId: { taskDigest, haGroupId: node.haGroupId } },
    });
    if (!intent || intent.companyDigest !== companyDigest) return { code: "gateway_intent_not_found" };
    if (intent.status === "ready" || intent.claimedAt === null) {
      return { code: "gateway_intent_not_claimed" };
    }
    if (input.outcome === "succeeded" && intent.status === "dispatched") {
      const updated = await tx.gatewayTaskIntent.updateMany({
        where: { id: intent.id, status: "dispatched" },
        data: { status: "completed", completedAt: now, updatedAt: now },
      });
      if (updated.count !== 1) return { code: "gateway_intent_not_found" };
      return { taskId: input.taskId, status: "completed" as const, completedAt: now.toISOString() };
    }
    if (input.outcome !== "succeeded" && intent.status === "dispatched") {
      const status = input.outcome;
      await tx.gatewayTaskIntent.updateMany({
        where: { id: intent.id, status: "dispatched" },
        data: { status, completedAt: now, updatedAt: now },
      });
      return { taskId: input.taskId, status, completedAt: now.toISOString() };
    }
    return { code: "gateway_intent_not_found" };
  });
}

export async function listGatewayApprovals(input: {
  gatewayId: string;
  companyId: string;
  now: Date;
}) {
  const intents = await listGatewayTaskIntents(input);
  return intents.map((intent) => ({
    taskId: intent.taskId,
    budgetVersion: intent.budgetVersion,
    status: "pending" as const,
  }));
}

export function createGatewayBindingTokenId(input: {
  companyDigest: string;
  haGroupId: string;
  nonce?: string;
}): string {
  return derivedPersistenceId([
    "gateway-binding-token",
    input.companyDigest,
    input.haGroupId,
    input.nonce ?? randomBytes(24).toString("base64url"),
  ]);
}
