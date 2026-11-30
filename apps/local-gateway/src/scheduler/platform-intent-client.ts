import type { KeyObject } from "node:crypto";

import { z } from "zod";

import type { GatewayDatabase } from "../persistence/sqlite";
import { sendGatewaySignedRequest } from "../platform/signed-request";

const gatewayReferenceSchema = z.string().trim().min(1).max(191);
const gatewayModelPolicySchema = z.object({
  provider: gatewayReferenceSchema,
  model: gatewayReferenceSchema,
  siteId: z.string().regex(/^[a-f0-9]{32}$/u).optional(),
  reasoningEffort: z.string().trim().min(1).max(64).optional(),
  fallback: z.literal("compatible_channel_only"),
}).strict();
const gatewayTaskIntentSchema = z.object({
  taskId: gatewayReferenceSchema,
  projectId: gatewayReferenceSchema,
  projectSlug: gatewayReferenceSchema,
  loopRunId: gatewayReferenceSchema,
  haGroupId: z.string().regex(/^[a-f0-9]{32}$/u),
  budgetVersion: z.number().int().positive(),
  budgetLimitMicroUsd: z.number().int().nonnegative().default(0),
  modelRouteRef: gatewayReferenceSchema,
  modelPolicy: gatewayModelPolicySchema,
  workflowVersionRef: gatewayReferenceSchema,
  pluginVersionRefs: z.array(gatewayReferenceSchema).max(128),
  credentialRequirements: z.array(z.object({
    name: gatewayReferenceSchema,
    purpose: z.enum(["database", "git", "license", "mcp", "other"]),
    version: z.number().int().positive(),
  }).strict()).max(128),
  taskShortId: z.string().trim().regex(/^[A-Z][A-Z0-9]{1,31}\d+$/u),
  priority: z.number().int().min(0).max(1_000),
  dueAt: z.iso.datetime({ offset: true }).optional(),
  idempotencyKey: gatewayReferenceSchema,
}).strict();

export type GatewayTaskIntent = z.infer<typeof gatewayTaskIntentSchema>;

export type PlatformIntentFetchResult =
  | { ok: true; intents: GatewayTaskIntent[] }
  | {
      ok: false;
      code:
        | "platform_unreachable"
        | "platform_rejected"
        | "platform_response_invalid";
      intents: [];
    };

const gatewayExecutionContextSchema = z.object({
  repository: z.object({
    url: z.string().trim().min(1).max(1_024),
    branch: z.string().trim().min(1).max(191),
    branchPolicy: z.object({
      allowedBranches: z.array(z.string().trim().min(1).max(191)).min(1).max(64),
    }).strict(),
  }).strict().nullable(),
  modelPolicy: gatewayModelPolicySchema,
  resources: z.object({
    gpu: z.boolean(),
    unityBuild: z.boolean(),
  }).strict(),
  deliveryPolicy: z.object({
    requireGitDelivery: z.boolean(),
  }).strict(),
  grants: z.array(z.unknown()).max(256),
  resourcePolicyVersion: z.string().regex(/^sha256:[a-f0-9]{64}$/u).optional(),
}).strict();

/**
 * 平台下发契约的本地镜像：网关是独立部署单元，不依赖 @humanthread/shared，
 * 因此这里重复一份严格 schema，任何字段漂移都会以 platform_response_invalid
 * 失败关闭，而不会把未知字段（尤其是凭证）当作 assignment 使用。
 */
export const platformExecutionAssignmentSchema = z.object({
  schemaVersion: z.literal(1),
  workerKind: z.literal("linux"),
  taskId: gatewayReferenceSchema,
  projectId: gatewayReferenceSchema,
  projectSlug: gatewayReferenceSchema,
  taskShortId: z.string().trim().regex(/^[A-Z][A-Z0-9]{1,31}\d+$/u),
  agentRunId: gatewayReferenceSchema,
  loopRunId: gatewayReferenceSchema,
  loopNodeRunId: gatewayReferenceSchema,
  loopNodeAttemptId: gatewayReferenceSchema,
  attemptNo: z.number().int().positive(),
  leaseGeneration: z.number().int().nonnegative(),
  acceptedThroughSequence: z.number().int().nonnegative(),
  prompt: z.string().min(1).max(200_000),
  credentialRequirements: z.array(z.object({
    name: gatewayReferenceSchema,
    purpose: z.enum(["database", "git", "license", "mcp", "other"]),
    version: z.number().int().positive(),
  }).strict()).max(128),
  executionContext: gatewayExecutionContextSchema,
  executionCredentials: z.object({
    apiKey: z.literal(""),
  }).strict(),
}).strict();

export type PlatformExecutionAssignment = z.infer<typeof platformExecutionAssignmentSchema>;

export type PlatformExecutionAssignmentFetchResult =
  | { ok: true; assignment: PlatformExecutionAssignment }
  | {
      ok: false;
      code:
        | "platform_unreachable"
        | "platform_rejected"
        | "platform_response_invalid"
        | "gateway_execution_assignment_not_found"
        | "gateway_execution_assignment_pending";
      assignment: null;
    };

export async function fetchPlatformExecutionAssignment(input: {
  platformUrl: string;
  companyId: string;
  taskId: string;
  gatewayId: string;
  sequence?: number;
  database?: GatewayDatabase;
  privateKey: KeyObject;
  fetch?: typeof fetch;
  now?: () => Date;
  nonce?: () => string;
}): Promise<PlatformExecutionAssignmentFetchResult> {
  const url = new URL("/api/gateway/execution-assignments", input.platformUrl);
  url.searchParams.set("companyId", input.companyId);
  url.searchParams.set("taskId", input.taskId);
  if (input.database && input.sequence !== undefined) {
    throw new Error("Gateway sequence reservation source must be unambiguous");
  }
  let response: Response;
  try {
    response = input.database
      ? await sendGatewaySignedRequest({
          database: input.database,
          url,
          method: "GET",
          body: "",
          gatewayId: input.gatewayId,
          privateKey: input.privateKey,
          ...(input.fetch ? { fetch: input.fetch } : {}),
          ...(input.now ? { now: input.now } : {}),
          ...(input.nonce ? { nonce: input.nonce } : {}),
        })
      : await sendExplicitlySequencedIntentRequest(input, url);
  } catch {
    return { ok: false, code: "platform_unreachable", assignment: null };
  }
  if (response.status === 404) {
    return { ok: false, code: "gateway_execution_assignment_not_found", assignment: null };
  }
  if (response.status === 409) {
    const pending = await platformErrorCode(response);
    return {
      ok: false,
      code: pending === "gateway_execution_assignment_pending"
        ? "gateway_execution_assignment_pending"
        : "platform_rejected",
      assignment: null,
    };
  }
  if (!response.ok) return { ok: false, code: "platform_rejected", assignment: null };

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { ok: false, code: "platform_response_invalid", assignment: null };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, code: "platform_response_invalid", assignment: null };
  }
  const envelope = payload as Record<string, unknown>;
  const result = envelope.result;
  if (envelope.ok !== true || !result || typeof result !== "object" || Array.isArray(result)) {
    return { ok: false, code: "platform_response_invalid", assignment: null };
  }
  const parsed = platformExecutionAssignmentSchema.safeParse((result as Record<string, unknown>).assignment);
  if (!parsed.success) return { ok: false, code: "platform_response_invalid", assignment: null };
  if (parsed.data.taskId !== input.taskId) {
    return { ok: false, code: "platform_response_invalid", assignment: null };
  }
  return { ok: true, assignment: parsed.data };
}

async function platformErrorCode(response: Response): Promise<string | null> {
  try {
    const value = await response.json();
    return value && typeof value === "object" && "errorCode" in value && typeof value.errorCode === "string"
      ? value.errorCode
      : null;
  } catch {
    return null;
  }
}

export async function fetchPlatformTaskIntents(input: {
  platformUrl: string;
  companyId: string;
  haGroupId: string;
  gatewayId: string;
  sequence?: number;
  database?: GatewayDatabase;
  privateKey: KeyObject;
  fetch?: typeof fetch;
  now?: () => Date;
  nonce?: () => string;
}): Promise<PlatformIntentFetchResult> {
  const url = new URL("/api/gateway/task-intents", input.platformUrl);
  url.searchParams.set("companyId", input.companyId);
  if (input.database && input.sequence !== undefined) {
    throw new Error("Gateway sequence reservation source must be unambiguous");
  }
  let response: Response;
  try {
    response = input.database
      ? await sendGatewaySignedRequest({
          database: input.database,
          url,
          method: "GET",
          body: "",
          gatewayId: input.gatewayId,
          privateKey: input.privateKey,
          ...(input.fetch ? { fetch: input.fetch } : {}),
          ...(input.now ? { now: input.now } : {}),
          ...(input.nonce ? { nonce: input.nonce } : {}),
        })
      : await sendExplicitlySequencedIntentRequest(input, url);
  } catch {
    return failure("platform_unreachable");
  }

  if (!response.ok) return failure("platform_rejected");

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return failure("platform_response_invalid");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return failure("platform_response_invalid");
  }
  const envelope = payload as Record<string, unknown>;
  if (envelope.ok !== true || !Array.isArray(envelope.result)) {
    return failure("platform_response_invalid");
  }

  const intents: GatewayTaskIntent[] = [];
  const taskIds = new Set<string>();
  const idempotencyKeys = new Map<string, string>();
  for (const candidate of envelope.result) {
    const parsed = gatewayTaskIntentSchema.safeParse(candidate);
    if (!parsed.success) return failure("platform_response_invalid");
    if (parsed.data.haGroupId !== input.haGroupId) continue;
    const taskIdForIntent = idempotencyKeys.get(parsed.data.idempotencyKey);
    if (taskIdForIntent !== undefined && taskIdForIntent !== parsed.data.taskId) {
      return failure("platform_response_invalid");
    }
    if (taskIds.has(parsed.data.taskId)) continue;
  taskIds.add(parsed.data.taskId);
    idempotencyKeys.set(parsed.data.idempotencyKey, parsed.data.taskId);
    intents.push(parsed.data);
  }
  return { ok: true, intents };
}

async function sendExplicitlySequencedIntentRequest(
  input: {
    gatewayId: string;
    sequence?: number;
    privateKey: KeyObject;
    fetch?: typeof fetch;
    now?: () => Date;
    nonce?: () => string;
  },
  url: URL,
): Promise<Response> {
  const sequence = input.sequence;
  if (sequence === undefined) throw new Error("Gateway sequence is required");
  const database = explicitSequenceDatabase(sequence);
  return sendGatewaySignedRequest({
    database,
    url,
    method: "GET",
    body: "",
    gatewayId: input.gatewayId,
    privateKey: input.privateKey,
    ...(input.fetch ? { fetch: input.fetch } : {}),
    ...(input.now ? { now: input.now } : {}),
    ...(input.nonce ? { nonce: input.nonce } : {}),
  });
}

function explicitSequenceDatabase(sequence: number): GatewayDatabase {
  return {
    transaction: <T>(operation: () => T) => operation(),
    setIdentity: () => undefined,
    getIdentity: () => null,
    setMeta: () => undefined,
    getMeta: (key: string) => key === "platform.lastSequence" ? String(sequence - 1) : null,
    pragma: () => 0,
    execute: () => undefined,
    queryOne: () => null,
    queryAll: () => [],
    migrationVersions: () => [],
    close: () => undefined,
  };
}

function failure(
  code: "platform_unreachable" | "platform_rejected" | "platform_response_invalid",
): PlatformIntentFetchResult {
  return { ok: false, code, intents: [] };
}

function gatewayRequestSigningMessage(input: {
  method: string;
  path: string;
  bodyDigest: string;
  timestamp: string;
  nonce: string;
  sequence: number;
}): string {
  return [
    "humanthread-gateway-request-v1",
    input.method.trim().toUpperCase(),
    input.path.trim(),
    input.bodyDigest.trim(),
    input.timestamp.trim(),
    input.nonce.trim(),
    String(input.sequence),
  ].join("\n");
}
