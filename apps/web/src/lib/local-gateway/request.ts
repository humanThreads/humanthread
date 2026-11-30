import { z } from "zod";

import {
  applyGatewayEventOnce,
  applyGatewayUsageOnce,
  claimGatewayTaskIntent,
  completeGatewayTaskIntent,
  recordGatewayHeartbeat,
  recordGatewayInventory,
  recordGatewayMigrationReceipt,
} from "@humanthread/db";
import { gatewayMigrationReceiptSchema } from "@humanthread/shared";

import {
  authenticateGatewayPlatformRequest,
  platformGatewayCompanyDigest,
  type PlatformGatewayAuthDependencies,
} from "./platform-auth";
import { gatewayErrorResponse, isGatewayResultError } from "./route-support";
import { handleSmartTeamAttemptCommand, SmartTeamAttemptGatewayError } from "./smart-team-attempt-gateway";

const gatewayId = z.string().regex(/^[a-f0-9]{32}$/u);
const companyId = z.string().trim().min(1).max(64);
const timestamp = z.iso.datetime({ offset: true });
const reference = z.string().trim().min(1).max(191);

export const heartbeatBodySchema = z.object({
  companyId,
  status: z.enum(["online", "offline", "draining"]),
  epoch: z.number().int().positive(),
  observedAt: timestamp,
  endpoint: z.url().max(1_024).optional(),
  endpointHints: z.array(z.url().max(1_024)).max(16).optional(),
  agentVersion: z.string().trim().min(1).max(64).optional(),
  imageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u).optional(),
}).strict();

export const eventBatchBodySchema = z.object({
  companyId,
  events: z.array(z.object({
    id: gatewayId,
    companyId,
    gatewayId,
    sequence: z.number().int().nonnegative(),
    idempotencyKey: reference,
    type: z.string().trim().regex(/^[a-z][a-z0-9_.-]{2,95}$/u),
    taskId: reference.nullable(),
    occurredAt: timestamp,
    payload: z.record(z.string(), z.unknown()),
  }).strict()).min(1).max(500),
}).strict().refine((value) => value.events.every((event) => event.companyId === value.companyId), {
  path: ["events"],
  message: "Every event must use the signed company",
}).refine((value) => value.events.every((event) => event.gatewayId === value.events[0]?.gatewayId), {
  path: ["events"],
  message: "Every event must use the same gateway",
});

export const usageBatchBodySchema = z.object({
  companyId,
  usage: z.array(z.object({
    id: gatewayId,
    companyId,
    gatewayId,
    idempotencyKey: reference,
    taskId: reference,
    attemptId: reference,
    requestId: reference,
    model: reference,
    channelRef: reference,
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    costUsd: z.number().finite().nonnegative().max(1_000_000),
    measurement: z.enum(["exact", "estimated"]),
    budgetVersion: z.number().int().positive(),
    occurredAt: timestamp,
  }).strict()).min(1).max(500),
}).strict().refine((value) => value.usage.every((entry) => entry.companyId === value.companyId), {
  path: ["usage"],
  message: "Every usage entry must use the signed company",
}).refine((value) => value.usage.every((entry) => entry.gatewayId === value.usage[0]?.gatewayId), {
  path: ["usage"],
  message: "Every usage entry must use the same gateway",
});

export const inventoryBodySchema = z.object({
  companyId,
  observedAt: timestamp,
  slots: z.array(z.object({
    slotId: reference,
    health: z.enum(["healthy", "degraded", "offline"]),
    lifecycle: z.enum(["idle", "busy", "starting", "draining", "blocked"]),
    pluginVersionRefs: z.array(reference).max(128),
    agentVersionRef: reference,
    imageReference: z.string().trim().regex(/^[^\s]+@sha256:[a-f0-9]{64}$/u).max(2_048).optional(),
    imageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u).optional(),
    imageVersionId: z.string().regex(/^[a-f0-9]{32}$/u).optional(),
  }).strict().superRefine((slot, context) => {
    const imageFields = [slot.imageReference, slot.imageDigest, slot.imageVersionId];
    if (imageFields.every((value) => value === undefined)) return;
    if (imageFields.some((value) => value === undefined)) {
      context.addIssue({ code: "custom", message: "Worker image metadata must be complete", path: ["imageVersionId"] });
      return;
    }
    if (!slot.imageReference!.endsWith(`@${slot.imageDigest}`)) {
      context.addIssue({ code: "custom", message: "Worker image reference and digest do not match", path: ["imageReference"] });
    }
  })).max(1_000),
  modelSites: z.array(z.object({
    siteId: gatewayId,
    name: reference,
    provider: reference,
    protocol: z.enum(["openai_responses", "anthropic_messages"]),
    endpointHost: z.string().trim().min(1).max(255),
    modelCount: z.number().int().nonnegative().max(1_000),
    models: z.array(reference).max(1_000),
    credentialVersion: z.number().int().positive(),
    health: z.enum(["healthy", "degraded", "unavailable", "unknown"]),
    configVersion: z.number().int().positive(),
    scopeRef: gatewayId,
  }).strict().refine((site) => site.models.length === site.modelCount, {
    path: ["modelCount"],
    message: "Model count must match the model inventory",
  })).max(1_000),
  credentials: z.array(z.object({
    projectId: gatewayId,
    name: reference,
    purpose: z.enum(["database", "git", "license", "mcp", "other"]),
    version: z.number().int().positive(),
    status: z.enum(["configured", "missing", "rotation_required", "revoked"]),
    scopeRef: gatewayId,
    lastUsedAt: timestamp.nullable(),
  }).strict()).max(10_000).optional(),
}).strict();

export const migrationReceiptBodySchema = z.object({
  companyId,
  event: z.object({
    id: gatewayId,
    sequence: z.number().int().nonnegative(),
    idempotencyKey: reference,
    occurredAt: timestamp,
  }).strict(),
  receipt: gatewayMigrationReceiptSchema,
}).strict();

export const taskIntentLifecycleBodySchema = z.object({
  companyId,
  taskId: reference,
  action: z.enum(["claim", "complete"]),
  outcome: z.enum(["succeeded", "failed", "cancelled"]).optional(),
  observedAt: timestamp,
}).strict().superRefine((value, context) => {
  if (value.action === "complete" && value.outcome === undefined) {
    context.addIssue({ code: "custom", message: "Completion outcome is required", path: ["outcome"] });
  }
  if (value.action === "claim" && value.outcome !== undefined) {
    context.addIssue({ code: "custom", message: "Claim outcome is not allowed", path: ["outcome"] });
  }
});

type AuthenticatedHandler = (
  request: Request,
  body: string,
) => Promise<Response>;

export async function handleSignedGatewayRequest(
  request: Request,
  dependencies: {
    authenticate?: typeof authenticateGatewayPlatformRequest;
    authOverrides?: Partial<PlatformGatewayAuthDependencies>;
    companyDigest?: (companyId: string) => string;
  } = {},
): Promise<Response> {
  return withSignedGatewayRequest(request, async (authenticatedRequest, body) => {
    const authenticated = await (dependencies.authenticate ?? authenticateGatewayPlatformRequest)({
      request: authenticatedRequest,
      body,
    }, dependencies.authOverrides);
    if (!authenticated.ok) return gatewayErrorResponse(authenticated.code, "Gateway request authentication failed");
    const parsed = z.object({ companyId }).passthrough().safeParse(JSON.parse(body));
    if (!parsed.success) return gatewayErrorResponse("validation_failed", "Gateway request is invalid");
    const companyDigest = (dependencies.companyDigest ?? platformGatewayCompanyDigest)(parsed.data.companyId);
    if (authenticated.companyDigest !== companyDigest) {
      return gatewayErrorResponse("gateway_company_mismatch", "Gateway company identity is invalid");
    }
    return dispatchAuthenticated(authenticatedRequest, body, authenticated.gatewayId, authenticated.haGroupId);
  });
}

async function withSignedGatewayRequest(request: Request, handler: AuthenticatedHandler): Promise<Response> {
  let body: string;
  try {
    body = await request.text();
  } catch {
    return gatewayErrorResponse("validation_failed", "Gateway request body could not be read");
  }
  try {
    return await handler(request, body);
  } catch (error) {
    if (error instanceof SyntaxError) return gatewayErrorResponse("validation_failed", "Gateway request is invalid");
    return gatewayErrorResponse(
      isGatewayResultError(error) ? error.code : "validation_failed",
      "Gateway request failed",
    );
  }
}

async function dispatchAuthenticated(request: Request, body: string, authenticatedGatewayId: string, authenticatedHaGroupId: string): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path === "/api/gateway/heartbeat") {
    const input = heartbeatBodySchema.parse(JSON.parse(body));
    const result = await recordGatewayHeartbeat({ ...input, gatewayId: authenticatedGatewayId });
    if (isGatewayResultError(result)) return gatewayErrorResponse(result.code, "Gateway heartbeat was rejected");
    return Response.json({ ok: true, result }, { headers: { "cache-control": "no-store" } });
  }
  if (path === "/api/gateway/smart-team-attempts") {
    let command: unknown;
    try { command = JSON.parse(body); } catch { return gatewayErrorResponse("validation_failed", "Gateway attempt command is invalid"); }
    try {
      const result = await handleSmartTeamAttemptCommand({
        gatewayId: authenticatedGatewayId,
        haGroupId: authenticatedHaGroupId,
        companyId: typeof command === "object" && command && "companyId" in command ? String((command as { companyId: unknown }).companyId) : "",
        command,
      });
      return Response.json({ ok: true, result }, { headers: { "cache-control": "no-store" } });
    } catch (error) {
      if (error instanceof SmartTeamAttemptGatewayError) return gatewayErrorResponse(error.code, "Smart team attempt command was rejected");
      throw error;
    }
  }
  if (path === "/api/gateway/events") {
    const input = eventBatchBodySchema.parse(JSON.parse(body));
    if (input.events.some((event) => event.gatewayId !== authenticatedGatewayId)) {
      return gatewayErrorResponse("gateway_company_mismatch", "Gateway event identity is invalid");
    }
    const results = [];
    for (const event of input.events) {
      const result = await applyGatewayEventOnce(event);
      results.push(isGatewayResultError(result)
        ? { index: results.length, status: "rejected" as const, code: result.code }
        : { index: results.length, status: result.duplicate ? "duplicate" as const : "accepted" as const });
    }
    return Response.json({
      ok: true,
      result: {
        accepted: results.filter((result) => result.status === "accepted").length,
        duplicates: results.filter((result) => result.status === "duplicate").length,
        rejected: results.filter((result) => result.status === "rejected"),
      },
    }, { headers: { "cache-control": "no-store" } });
  }
  if (path === "/api/gateway/usage") {
    const input = usageBatchBodySchema.parse(JSON.parse(body));
    if (input.usage.some((entry) => entry.gatewayId !== authenticatedGatewayId)) {
      return gatewayErrorResponse("gateway_company_mismatch", "Gateway usage identity is invalid");
    }
    const results = [];
    for (const entry of input.usage) {
      const result = await applyGatewayUsageOnce(entry);
      results.push(isGatewayResultError(result)
        ? { index: results.length, status: "rejected" as const, code: result.code }
        : { index: results.length, status: result.duplicate ? "duplicate" as const : "accepted" as const });
    }
    return Response.json({
      ok: true,
      result: {
        accepted: results.filter((result) => result.status === "accepted").length,
        duplicates: results.filter((result) => result.status === "duplicate").length,
        rejected: results.filter((result) => result.status === "rejected"),
      },
    }, { headers: { "cache-control": "no-store" } });
  }
  if (path === "/api/gateway/inventory") {
    const input = inventoryBodySchema.parse({ modelSites: [], credentials: [], ...JSON.parse(body) });
    const result = await recordGatewayInventory({
      ...input,
      credentials: input.credentials ?? [],
      gatewayId: authenticatedGatewayId,
    });
    if (isGatewayResultError(result)) return gatewayErrorResponse(result.code, "Gateway inventory was rejected");
    return Response.json({ ok: true, result }, { headers: { "cache-control": "no-store" } });
  }
  if (path === "/api/gateway/migration-receipt") {
    const input = migrationReceiptBodySchema.parse(JSON.parse(body));
    if (input.receipt.gatewayId !== authenticatedGatewayId) {
      return gatewayErrorResponse("migration_receipt_mismatch", "Gateway migration receipt identity is invalid");
    }
    try {
      const batch = await recordGatewayMigrationReceipt({
        gatewayId: authenticatedGatewayId,
        receipt: input.receipt,
        event: input.event,
      });
      return Response.json({ ok: true, result: { batchId: batch.batchId, status: batch.status } }, {
        headers: { "cache-control": "no-store" },
      });
    } catch (error) {
      const code = typeof error === "object" && error && "code" in error
        ? String((error as { code: unknown }).code)
        : "migration_receipt_mismatch";
      return gatewayErrorResponse(code, "Gateway migration receipt was rejected");
    }
  }
  if (path === "/api/gateway/task-intent-lifecycle") {
    const input = taskIntentLifecycleBodySchema.parse(JSON.parse(body));
    const result = input.action === "claim"
      ? await claimGatewayTaskIntent({
          gatewayId: authenticatedGatewayId,
          companyId: input.companyId,
          taskId: input.taskId,
          now: new Date(input.observedAt),
        })
      : await completeGatewayTaskIntent({
          gatewayId: authenticatedGatewayId,
          companyId: input.companyId,
          taskId: input.taskId,
          outcome: input.outcome!,
          now: new Date(input.observedAt),
        });
    if (isGatewayResultError(result)) return gatewayErrorResponse(result.code, "Gateway task intent was rejected");
    return Response.json({ ok: true, result }, { headers: { "cache-control": "no-store" } });
  }
  return gatewayErrorResponse("gateway_not_found", "Gateway endpoint was not found");
}
