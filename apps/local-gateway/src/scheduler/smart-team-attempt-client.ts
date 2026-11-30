import type { KeyObject } from "node:crypto";
import { z } from "zod";

import type { GatewayDatabase } from "../persistence/sqlite";
import { sendGatewaySignedRequest } from "../platform/signed-request";

const reference = z.string().trim().min(1).max(191);
const digest = z.string().regex(/^[a-f0-9]{32}$/u);
const attemptSchema = z.object({
  attemptId: digest,
  requestId: digest,
  attemptNo: z.number().int().positive(),
  leaseGeneration: z.number().int().positive(),
  capabilityVersionId: digest,
  /** 能力版本摘要（sha256:…）；平台未下发时保持缺省，不用标识冒充。 */
  capabilityVersionDigest: z.string().trim().regex(/^sha256:[a-f0-9]{64}$/u).optional(),
  executionTarget: reference,
  objective: z.string(),
  expectedArtifact: z.unknown().optional(),
  modelPolicy: z.unknown().optional(),
  capabilityId: z.string().trim().min(1).max(191).nullable().optional(),
  workerExecutionContext: z.unknown().optional(),
}).strict();

export type SmartTeamAttemptView = z.infer<typeof attemptSchema>;

export type SmartTeamAttemptClientResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: "platform_unreachable" | "platform_rejected" | "platform_response_invalid";
      /** 平台返回的错误码/信息，便于网关日志定位真实拒绝原因。 */
      detail?: string;
    };

interface CommonInput {
  platformUrl: string;
  companyId: string;
  gatewayId: string;
  privateKey: KeyObject;
  database?: GatewayDatabase;
  fetch?: typeof fetch;
  now?: () => Date;
  nonce?: () => string;
}

async function request<T>(
  input: CommonInput,
  action: "list" | "claim" | "renew" | "report" | "revoke",
  body: Record<string, unknown>,
  parse: (value: unknown) => T,
): Promise<SmartTeamAttemptClientResult<T>> {
  const url = new URL("/api/gateway/smart-team-attempts", input.platformUrl);
  let response: Response;
  try {
    response = await sendGatewaySignedRequest({
      database: input.database as GatewayDatabase,
      url,
      method: "POST",
      body: JSON.stringify({ companyId: input.companyId, action, ...body }),
      gatewayId: input.gatewayId,
      privateKey: input.privateKey,
      ...(input.fetch ? { fetch: input.fetch } : {}),
      ...(input.now ? { now: input.now } : {}),
      ...(input.nonce ? { nonce: input.nonce } : {}),
    });
  } catch {
    return { ok: false, code: "platform_unreachable" };
  }
  let payload: unknown;
  try { payload = await response.json(); } catch { return { ok: false, code: "platform_response_invalid" }; }
  if (!response.ok) {
    // 平台拒绝时必须带出真实原因，否则网关只能看到笼统的 platform_rejected。
    const errorCode = payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>).code ?? (payload as Record<string, unknown>).errorCode
      : null;
    const errorMessage = payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>).error
      : null;
    return {
      ok: false,
      code: "platform_rejected",
      detail: `http=${response.status} code=${String(errorCode ?? "")} error=${String(errorMessage ?? "")}`.slice(0, 300),
    };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || (payload as Record<string, unknown>).ok !== true) {
    return { ok: false, code: "platform_response_invalid" };
  }
  try { return { ok: true, value: parse((payload as Record<string, unknown>).result) }; }
  catch { return { ok: false, code: "platform_response_invalid" }; }
}

export async function listSmartTeamAttempts(input: CommonInput & { limit?: number }): Promise<SmartTeamAttemptClientResult<SmartTeamAttemptView[]>> {
  return request(input, "list", { ...(input.limit ? { limit: input.limit } : {}) }, (value) => {
    const parsed = z.array(attemptSchema).safeParse(value);
    if (!parsed.success) throw new Error("invalid attempts");
    return parsed.data;
  });
}

export async function claimSmartTeamAttempt(input: CommonInput & {
  requestId: string; attemptId: string; commandId: string; workerId: string;
  expectedLeaseGeneration: number; leaseDurationMs: number;
}): Promise<SmartTeamAttemptClientResult<{ attemptId: string; leaseGeneration: number; leaseExpiresAt: string; duplicate: boolean }>> {
  return request(input, "claim", {
    requestId: input.requestId, attemptId: input.attemptId, commandId: input.commandId,
    workerId: input.workerId, expectedLeaseGeneration: input.expectedLeaseGeneration, leaseDurationMs: input.leaseDurationMs,
  }, (value) => z.object({ attemptId: digest, leaseGeneration: z.number().int().positive(), leaseExpiresAt: z.string(), duplicate: z.boolean() }).strict().parse(value));
}

export async function renewSmartTeamAttempt(input: CommonInput & {
  requestId: string; attemptId: string; commandId: string; workerId: string;
  expectedLeaseGeneration: number; leaseDurationMs: number;
}): Promise<SmartTeamAttemptClientResult<{ attemptId: string; leaseGeneration: number; leaseExpiresAt: string; duplicate: boolean }>> {
  return request(input, "renew", {
    requestId: input.requestId, attemptId: input.attemptId, commandId: input.commandId,
    workerId: input.workerId, expectedLeaseGeneration: input.expectedLeaseGeneration, leaseDurationMs: input.leaseDurationMs,
  }, (value) => z.object({ attemptId: digest, leaseGeneration: z.number().int().positive(), leaseExpiresAt: z.string(), duplicate: z.boolean() }).strict().parse(value));
}

export async function reportSmartTeamAttempt(input: CommonInput & {
  requestId: string; attemptId: string; workerId: string; leaseGeneration: number;
  capabilityVersionId: string; authorizedCapabilityVersionId: string;
  artifactVersion: string; fingerprint: string; status?: "succeeded" | "failed"; budgetSpentMicroUsd?: number;
  /** 模型真实输出文本，平台据此写回会话。 */
  outputText?: string;
  /** 多轮执行的分轮产出。 */
  turns?: unknown[];
  capabilityVersionDigest?: string; authorizedCapabilityVersionDigest?: string;
}): Promise<SmartTeamAttemptClientResult<{ requestId: string; attemptId: string; duplicate: boolean; taskEffect: "none"; revision: number }>> {
  return request(input, "report", {
    requestId: input.requestId, attemptId: input.attemptId, workerId: input.workerId,
    leaseGeneration: input.leaseGeneration,
    ...(input.capabilityVersionDigest ? { capabilityVersionDigest: input.capabilityVersionDigest } : {}),
    ...(input.authorizedCapabilityVersionDigest ? { authorizedCapabilityVersionDigest: input.authorizedCapabilityVersionDigest } : {}),
    ...(input.capabilityVersionDigest ? {} : { capabilityVersionId: input.capabilityVersionId }),
    ...(input.authorizedCapabilityVersionDigest ? {} : { authorizedCapabilityVersionId: input.authorizedCapabilityVersionId }),
    artifactVersion: input.artifactVersion,
    fingerprint: input.fingerprint, ...(input.status ? { status: input.status } : {}),
    ...(input.budgetSpentMicroUsd === undefined ? {} : { budgetSpentMicroUsd: input.budgetSpentMicroUsd }),
    ...(input.outputText === undefined ? {} : { outputText: input.outputText }),
    ...(input.turns === undefined ? {} : { turns: input.turns }),
  }, (value) => z.object({ requestId: digest, attemptId: digest, duplicate: z.boolean(), taskEffect: z.literal("none"), revision: z.number().int().positive() }).strict().parse(value));
}

export async function revokeSmartTeamAttempt(input: CommonInput & {
  requestId: string; attemptId: string; commandId: string; reason: string;
}): Promise<SmartTeamAttemptClientResult<{ requestId: string; cancelled: boolean; revision: number }>> {
  return request(input, "revoke", { requestId: input.requestId, attemptId: input.attemptId, commandId: input.commandId, reason: input.reason },
    (value) => z.object({ requestId: digest, cancelled: z.boolean(), revision: z.number().int().positive() }).strict().parse(value));
}
