import { createHash } from "node:crypto";

export type CollaborationExecutionTarget = "local_gateway" | "linux_worker" | "desktop";
export type CollaborationRequestStatus = "open" | "running" | "delivered" | "failed" | "cancelled";
export type CollaborationAttemptStatus = "active" | "succeeded" | "failed" | "cancelled" | "superseded";

export type CollaborationContractErrorCode =
  | "invalid_input"
  | "request_cancelled"
  | "capability_not_authorized"
  | "capability_revoked"
  | "command_conflict"
  | "attempt_not_found"
  | "attempt_not_active"
  | "stale_attempt"
  | "stale_lease"
  | "artifact_version_required";

export class CollaborationContractError extends Error {
  readonly code: CollaborationContractErrorCode;

  constructor(code: CollaborationContractErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "CollaborationContractError";
    this.code = code;
  }
}

export interface CollaborationResultSnapshot {
  artifactVersion: string;
  fingerprint: string;
  recordedAt: string;
}

export interface CollaborationAttempt {
  id: string;
  requestId: string;
  attempt: number;
  actorId: string;
  capabilityVersionId: string;
  executionTarget: CollaborationExecutionTarget;
  /** One active lease generation per attempt; a new attempt always starts at 1. */
  leaseGeneration: number;
  status: CollaborationAttemptStatus;
  /** Request revision this attempt was created against. */
  requestRevision: number;
  startedAt: string;
  finishedAt?: string;
  result?: CollaborationResultSnapshot;
}

export interface CollaborationCommandReceipt {
  commandId: string;
  kind: "create_request" | "start_attempt" | "cancel_request";
  fingerprint: string;
  attemptId?: string;
}

export interface CollaborationRequest {
  id: string;
  projectId: string;
  taskId: string;
  createdBy: string;
  status: CollaborationRequestStatus;
  revision: number;
  attempts: CollaborationAttempt[];
  receipts: CollaborationCommandReceipt[];
}

export interface CreateCollaborationRequestInput {
  projectId: string;
  taskId: string;
  createdBy: string;
  commandId: string;
}

export interface StartCollaborationAttemptInput {
  commandId: string;
  actorId: string;
  capabilityVersionId: string;
  /** Current server-side grant; must equal the pinned capability version. */
  authorizedCapabilityVersionId: string;
  executionTarget: CollaborationExecutionTarget;
  /** Parallel keeps other active attempts alive; retry supersedes them. */
  mode?: "parallel" | "retry";
  now?: string;
}

export interface RecordCollaborationResultInput {
  attemptId: string;
  leaseGeneration: number;
  capabilityVersionId: string;
  /** Current server-side grant; revocation rejects the report. */
  authorizedCapabilityVersionId: string;
  artifactVersion: string;
  fingerprint: string;
  status?: "succeeded" | "failed";
  now?: string;
}

export interface CollaborationResult {
  request: CollaborationRequest;
  attempt: CollaborationAttempt;
  duplicate: boolean;
  /** Expert delivery never advances the parent Task; leader acceptance does. */
  taskEffect: "none";
}

export interface CancelCollaborationRequestInput {
  commandId: string;
  reason: string;
  now?: string;
}

const requestDigest = (input: CreateCollaborationRequestInput) =>
  digest(["collaboration-request", input.projectId, input.taskId, input.commandId]);

const attemptDigest = (requestId: string, attempt: number, target: CollaborationExecutionTarget) =>
  digest(["collaboration-attempt", requestId, String(attempt), target]);

function digest(parts: readonly string[]): string {
  return createHash("md5").update(parts.join("\0")).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new CollaborationContractError("invalid_input", `${field} 不能为空`);
  return value.trim();
}

function requireTarget(value: unknown): CollaborationExecutionTarget {
  if (value !== "local_gateway" && value !== "linux_worker" && value !== "desktop") {
    throw new CollaborationContractError("invalid_input", "执行目标无效");
  }
  return value;
}

function nowOf(value: string | undefined): string {
  const now = value ?? new Date().toISOString();
  if (Number.isNaN(Date.parse(now))) throw new CollaborationContractError("invalid_input", "时间无效");
  return now;
}

function fingerprint(input: unknown): string {
  return createHash("sha256").update(canonicalJson(input)).digest("hex");
}

function attemptById(request: CollaborationRequest, attemptId: string): CollaborationAttempt | undefined {
  return request.attempts.find((attempt) => attempt.id === attemptId);
}

function receiptById(request: CollaborationRequest, commandId: string): CollaborationCommandReceipt | undefined {
  return request.receipts.find((receipt) => receipt.commandId === commandId);
}

function replaceAttempt(request: CollaborationRequest, next: CollaborationAttempt): CollaborationAttempt[] {
  return request.attempts.map((attempt) => (attempt.id === next.id ? next : attempt));
}

function requestStatusFor(attempts: readonly CollaborationAttempt[]): CollaborationRequestStatus {
  const active = attempts.some((attempt) => attempt.status === "active");
  const succeeded = attempts.some((attempt) => attempt.status === "succeeded");
  if (active) return "running";
  if (succeeded) return "delivered";
  if (attempts.length && attempts.every((attempt) => attempt.status === "failed")) return "failed";
  return "running";
}

export function createCollaborationRequest(input: CreateCollaborationRequestInput): CollaborationRequest {
  const projectId = requireText(input.projectId, "projectId");
  const taskId = requireText(input.taskId, "taskId");
  const createdBy = requireText(input.createdBy, "createdBy");
  const commandId = requireText(input.commandId, "commandId");
  return {
    id: requestDigest({ projectId, taskId, createdBy, commandId }),
    projectId,
    taskId,
    createdBy,
    status: "open",
    revision: 1,
    attempts: [],
    receipts: [{ commandId, kind: "create_request", fingerprint: fingerprint({ projectId, taskId, createdBy }) }],
  };
}

export function startCollaborationAttempt(
  request: CollaborationRequest,
  input: StartCollaborationAttemptInput,
): { request: CollaborationRequest; attempt: CollaborationAttempt } {
  if (request.status === "cancelled") throw new CollaborationContractError("request_cancelled", "请求已取消");
  const commandId = requireText(input.commandId, "commandId");
  const actorId = requireText(input.actorId, "actorId");
  const capabilityVersionId = requireText(input.capabilityVersionId, "capabilityVersionId");
  const authorizedCapabilityVersionId = requireText(input.authorizedCapabilityVersionId, "authorizedCapabilityVersionId");
  const executionTarget = requireTarget(input.executionTarget);
  const mode = input.mode ?? "parallel";
  if (mode !== "parallel" && mode !== "retry") throw new CollaborationContractError("invalid_input", "尝试模式无效");
  if (capabilityVersionId !== authorizedCapabilityVersionId) {
    throw new CollaborationContractError("capability_not_authorized", "能力版本未获授权或已撤权");
  }
  const receiptFingerprint = fingerprint({ actorId, capabilityVersionId, executionTarget, mode });
  const existing = receiptById(request, commandId);
  if (existing) {
    if (existing.kind !== "start_attempt" || existing.fingerprint !== receiptFingerprint) {
      throw new CollaborationContractError("command_conflict", "同一命令携带了不同载荷");
    }
    const existingAttempt = existing.attemptId ? attemptById(request, existing.attemptId) : undefined;
    if (!existingAttempt) throw new CollaborationContractError("attempt_not_found", "命令回执指向的尝试不存在");
    return { request, attempt: existingAttempt };
  }

  const now = nowOf(input.now);
  const attemptNo = request.attempts.reduce((max, attempt) => Math.max(max, attempt.attempt), 0) + 1;
  const attempt: CollaborationAttempt = {
    id: attemptDigest(request.id, attemptNo, executionTarget),
    requestId: request.id,
    attempt: attemptNo,
    actorId,
    capabilityVersionId,
    executionTarget,
    leaseGeneration: 1,
    status: "active",
    requestRevision: request.revision + 1,
    startedAt: now,
  };
  const attempts = request.attempts.map((current) => mode === "retry" && current.status === "active"
    ? { ...current, status: "superseded" as const, finishedAt: now }
    : current);
  return {
    request: {
      ...request,
      status: "running",
      revision: request.revision + 1,
      attempts: [...attempts, attempt],
      receipts: [...request.receipts, { commandId, kind: "start_attempt", fingerprint: receiptFingerprint, attemptId: attempt.id }],
    },
    attempt,
  };
}

export function recordCollaborationResult(
  request: CollaborationRequest,
  input: RecordCollaborationResultInput,
): CollaborationResult {
  if (request.status === "cancelled") throw new CollaborationContractError("request_cancelled", "请求已取消");
  const attemptId = requireText(input.attemptId, "attemptId");
  const capabilityVersionId = requireText(input.capabilityVersionId, "capabilityVersionId");
  const authorizedCapabilityVersionId = requireText(input.authorizedCapabilityVersionId, "authorizedCapabilityVersionId");
  if (capabilityVersionId !== authorizedCapabilityVersionId) {
    throw new CollaborationContractError("capability_revoked", "能力版本已撤权，结果不能受理");
  }
  const attempt = attemptById(request, attemptId);
  if (!attempt) throw new CollaborationContractError("attempt_not_found", "尝试不存在");
  if (attempt.capabilityVersionId !== capabilityVersionId) {
    throw new CollaborationContractError("capability_revoked", "结果携带的能力版本与尝试不一致");
  }
  const status = input.status ?? "succeeded";
  if (status !== "succeeded" && status !== "failed") throw new CollaborationContractError("invalid_input", "结果状态无效");
  const artifactVersion = typeof input.artifactVersion === "string" ? input.artifactVersion.trim() : "";
  if (status === "succeeded" && !artifactVersion) {
    throw new CollaborationContractError("artifact_version_required", "成功结果必须携带产物版本");
  }
  const fingerprintValue = requireText(input.fingerprint, "fingerprint");
  const now = nowOf(input.now);

  if (attempt.status === "superseded") throw new CollaborationContractError("stale_attempt", "旧尝试已被新尝试替换");
  if (attempt.status === "cancelled") throw new CollaborationContractError("attempt_not_active", "尝试已取消");
  if (attempt.status !== "active") {
    if (attempt.result?.fingerprint === fingerprintValue && (status === "failed" || attempt.result.artifactVersion === artifactVersion)) {
      return { request, attempt, duplicate: true, taskEffect: "none" };
    }
    throw new CollaborationContractError("attempt_not_active", "尝试已结束，不能再次接管");
  }
  if (input.leaseGeneration !== attempt.leaseGeneration) {
    throw new CollaborationContractError("stale_lease", "租约代次已过期");
  }

  const nextAttempt: CollaborationAttempt = {
    ...attempt,
    status,
    finishedAt: now,
    result: { artifactVersion, fingerprint: fingerprintValue, recordedAt: now },
  };
  const attempts = replaceAttempt(request, nextAttempt);
  return {
    request: { ...request, status: requestStatusFor(attempts), revision: request.revision + 1, attempts },
    attempt: nextAttempt,
    duplicate: false,
    taskEffect: "none",
  };
}

export function cancelCollaborationRequest(
  request: CollaborationRequest,
  input: CancelCollaborationRequestInput,
): CollaborationRequest {
  const commandId = requireText(input.commandId, "commandId");
  const reason = requireText(input.reason, "reason");
  const receiptFingerprint = fingerprint({ reason });
  const existing = receiptById(request, commandId);
  if (existing) {
    if (existing.kind !== "cancel_request" || existing.fingerprint !== receiptFingerprint) {
      throw new CollaborationContractError("command_conflict", "同一命令携带了不同载荷");
    }
    return request.status === "cancelled" ? request : { ...request, status: "cancelled" };
  }
  if (request.status === "cancelled") return request;
  const now = nowOf(input.now);
  return {
    ...request,
    status: "cancelled",
    revision: request.revision + 1,
    attempts: request.attempts.map((attempt) => attempt.status === "active"
      ? { ...attempt, status: "cancelled" as const, finishedAt: now }
      : attempt),
    receipts: [...request.receipts, { commandId, kind: "cancel_request", fingerprint: receiptFingerprint }],
  };
}
