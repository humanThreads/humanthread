import { createHash, type KeyObject } from "node:crypto";

import type { GatewayDatabase } from "../persistence/sqlite";
import { LOCAL_GATEWAY_AGENT_VERSION } from "../bootstrap/agent-version";
import { sendGatewaySignedRequest } from "./signed-request";

const SIGNING_DOMAIN = "humanthread-gateway-request-v1";
const META_PREFIX = "platform.";
const LAST_HEARTBEAT_META = "platform.lastHeartbeatAt";

export interface GatewayInventorySnapshot {
  slots: Array<{
    slotId: string;
    health: "healthy" | "degraded" | "offline";
    lifecycle: "idle" | "busy" | "starting" | "draining" | "blocked";
    pluginVersionRefs: string[];
    agentVersionRef: string;
    imageReference?: string | undefined;
    imageDigest?: string | undefined;
    imageVersionId?: string | undefined;
  }>;
  modelSites: Array<{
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
  }>;
  credentials?: Array<{
    projectId: string;
    name: string;
    purpose: "database" | "git" | "license" | "mcp" | "other";
    version: number;
    status: "configured" | "missing" | "rotation_required" | "revoked";
    scopeRef: string;
    lastUsedAt: string | null;
  }>;
}

type GatewayRole = "leader" | "standby";

export interface GatewayPlatformIdentityInput {
  database: GatewayDatabase;
  apiBaseUrl: string;
  companyId: string;
  haGroupId: string;
  installationId: string;
  role: GatewayRole;
  endpoint: string;
  publicKey: string;
  privateKey: KeyObject;
  fingerprint: string;
  now?: () => Date;
  nonce?: () => string;
  fetch?: typeof fetch;
  agentVersion?: string;
  imageDigest?: string;
}

export interface RegisterAndHeartbeatGatewayInput extends GatewayPlatformIdentityInput {
  bindingToken: string;
  consumeBindingToken?: () => Promise<void>;
  onHeartbeatSuccess?: (heartbeatAt: Date) => void;
  inventory?: () => Promise<GatewayInventorySnapshot>;
}

interface RegistrationMetadata {
  nodeId: string;
  companyId: string;
  haGroupId: string;
  installationId: string;
  role: GatewayRole;
  endpoint: string;
  lastSequence: number;
}

export interface GatewayHeartbeatInput extends RegisterAndHeartbeatGatewayInput {
  lastSequence?: number;
}

export async function registerAndHeartbeatGateway(input: RegisterAndHeartbeatGatewayInput): Promise<RegistrationMetadata> {
  const existing = readMetadata(input.database);
  const metadata = existing ?? await register(input);
  if (!existing) await input.consumeBindingToken?.();
  await sendHeartbeat(input, metadata);
  const inventory = await input.inventory?.().catch(() => null);
  await sendInventory(input, metadata, inventory ?? defaultInventory()).catch(() => undefined);
  return metadata;
}

export async function heartbeatGateway(input: GatewayHeartbeatInput): Promise<number> {
  const metadata = readMetadata(input.database);
  if (!metadata) throw new Error("Gateway platform registration is missing");
  if (metadata.companyId !== input.companyId || metadata.haGroupId !== input.haGroupId
    || metadata.role !== input.role) {
    throw new Error("Gateway platform registration does not match local configuration");
  }
  if (metadata.installationId !== input.installationId) {
    metadata.installationId = input.installationId;
    input.database.setMeta("platform.installationId", input.installationId);
  }
  await sendHeartbeat(input, metadata);
  const inventory = await input.inventory?.().catch(() => null);
  if (inventory) await sendInventory(input, metadata, inventory).catch(() => undefined);
  return readMetadata(input.database)?.lastSequence ?? metadata.lastSequence;
}

export function readLastSuccessfulHeartbeat(database: GatewayDatabase): Date | null {
  const value = database.getMeta(LAST_HEARTBEAT_META);
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

export function updateSuccessfulHeartbeat(
  database: GatewayDatabase,
  heartbeatAt: Date,
  publish?: (heartbeatAt: Date) => void,
): void {
  database.setMeta(LAST_HEARTBEAT_META, heartbeatAt.toISOString());
  publish?.(heartbeatAt);
}

export function readGatewayRegistrationMetadata(database: GatewayDatabase): RegistrationMetadata | null {
  return readMetadata(database);
}

async function register(input: RegisterAndHeartbeatGatewayInput): Promise<RegistrationMetadata> {
  const response = await (input.fetch ?? fetch)(platformEndpoint(input.apiBaseUrl, "/api/gateway/register"), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-gateway-binding-token": input.bindingToken,
    },
    body: JSON.stringify({
      installationId: input.installationId,
      companyId: input.companyId,
      haGroupId: input.haGroupId,
      publicKey: input.publicKey,
      fingerprint: input.fingerprint,
      endpoint: input.endpoint,
      role: input.role,
      epoch: 1,
      endpointHints: [input.endpoint],
      ...(input.agentVersion ? { agentVersion: input.agentVersion } : {}),
      ...(input.imageDigest ? { imageDigest: input.imageDigest } : {}),
    }),
  });
  const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
  const result = payload?.result && typeof payload.result === "object"
    ? payload.result as Record<string, unknown>
    : null;
  if (!response.ok || payload?.ok !== true || typeof result?.nodeId !== "string"
    || !/^[a-f0-9]{32}$/u.test(result.nodeId)) {
    const code = typeof payload?.errorCode === "string" ? payload.errorCode : `http_${response.status}`;
    throw new Error(`Gateway registration failed: ${code}`);
  }
  const metadata: RegistrationMetadata = {
    nodeId: result.nodeId,
    companyId: input.companyId,
    haGroupId: input.haGroupId,
    installationId: input.installationId,
    role: input.role,
    endpoint: input.endpoint,
    lastSequence: 0,
  };
  input.database.transaction(() => persistMetadata(input.database, metadata));
  return metadata;
}

async function sendHeartbeat(input: RegisterAndHeartbeatGatewayInput, metadata: RegistrationMetadata): Promise<void> {
  let heartbeatAt = new Date();
  const body = (timestamp: string) => {
    heartbeatAt = new Date(timestamp);
    return JSON.stringify({
      companyId: metadata.companyId,
      status: "online",
      epoch: 1,
      observedAt: timestamp,
      endpoint: input.endpoint,
      endpointHints: [input.endpoint],
      ...(input.agentVersion ? { agentVersion: input.agentVersion } : {}),
      ...(input.imageDigest ? { imageDigest: input.imageDigest } : {}),
    });
  };
  const response = await sendGatewaySignedRequest({
    database: input.database,
    url: platformEndpoint(input.apiBaseUrl, "/api/gateway/heartbeat"),
    method: "POST",
    body,
    gatewayId: metadata.nodeId,
    privateKey: input.privateKey,
    ...(input.fetch ? { fetch: input.fetch } : {}),
    ...(input.now ? { now: input.now } : {}),
    ...(input.nonce ? { nonce: input.nonce } : {}),
  });
  const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok || payload?.ok !== true) {
    const code = typeof payload?.errorCode === "string" ? payload.errorCode : `http_${response.status}`;
    throw new Error(`Gateway heartbeat failed: ${code}`);
  }
  input.database.transaction(() => {
    input.database.setMeta("platform.endpoint", input.endpoint);
    updateSuccessfulHeartbeat(input.database, heartbeatAt, input.onHeartbeatSuccess);
  });
}

async function sendInventory(
  input: RegisterAndHeartbeatGatewayInput,
  metadata: RegistrationMetadata,
  inventory: GatewayInventorySnapshot = defaultInventory(),
): Promise<void> {
  const body = (timestamp: string) => JSON.stringify({
    companyId: metadata.companyId,
    observedAt: timestamp,
    slots: inventory.slots,
    modelSites: inventory.modelSites,
    ...(inventory.credentials === undefined ? {} : { credentials: inventory.credentials }),
  });
  const response = await sendGatewaySignedRequest({
    database: input.database,
    url: platformEndpoint(input.apiBaseUrl, "/api/gateway/inventory"),
    method: "POST",
    body,
    gatewayId: metadata.nodeId,
    privateKey: input.privateKey,
    ...(input.fetch ? { fetch: input.fetch } : {}),
    ...(input.now ? { now: input.now } : {}),
    ...(input.nonce ? { nonce: input.nonce } : {}),
  });
  const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok || payload?.ok !== true) {
    const code = typeof payload?.errorCode === "string" ? payload.errorCode : `http_${response.status}`;
    throw new Error(`Gateway inventory reporting failed: ${code}`);
  }
}

function defaultInventory(): GatewayInventorySnapshot {
  return {
    slots: [{
      slotId: "local-worker-1",
      health: "healthy",
      lifecycle: "idle",
      pluginVersionRefs: [],
      agentVersionRef: LOCAL_GATEWAY_AGENT_VERSION,
    }],
    modelSites: [],
  };
}

function platformEndpoint(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/$/u, "")}${path}`;
}

function readMetadata(database: GatewayDatabase): RegistrationMetadata | null {
  const nodeId = database.getMeta("platform.nodeId");
  if (!nodeId) return null;
  const metadata = {
    nodeId,
    companyId: database.getMeta("platform.companyId") ?? "",
    haGroupId: database.getMeta("platform.haGroupId") ?? "",
    installationId: database.getMeta("platform.installationId") ?? "",
    role: database.getMeta("platform.role") as GatewayRole,
    endpoint: database.getMeta("platform.endpoint") ?? "",
    lastSequence: Number(database.getMeta("platform.lastSequence") ?? "0"),
  };
  if (!/^[a-f0-9]{32}$/u.test(metadata.nodeId) || !Number.isSafeInteger(metadata.lastSequence)
    || metadata.lastSequence < 0) {
    throw new Error("Gateway platform registration metadata is invalid");
  }
  return metadata;
}

function persistMetadata(database: GatewayDatabase, metadata: RegistrationMetadata): void {
  for (const [key, value] of Object.entries({
    nodeId: metadata.nodeId,
    companyId: metadata.companyId,
    haGroupId: metadata.haGroupId,
    installationId: metadata.installationId,
    role: metadata.role,
    endpoint: metadata.endpoint,
    lastSequence: metadata.lastSequence,
  })) {
    database.setMeta(`${META_PREFIX}${key}`, String(value));
  }
}

export function gatewayRequestSigningMessage(input: {
  method: string;
  path: string;
  bodyDigest: string;
  timestamp: string;
  nonce: string;
  sequence: number;
}): string {
  return [
    SIGNING_DOMAIN,
    input.method,
    input.path,
    input.bodyDigest,
    input.timestamp,
    input.nonce,
    String(input.sequence),
  ].join("\n");
}

export function gatewayRequestBodyDigest(body: string): string {
  return `sha256:${createHash("sha256").update(body, "utf8").digest("hex")}`;
}
