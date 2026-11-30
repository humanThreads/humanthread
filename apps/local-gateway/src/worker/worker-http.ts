import { z } from "zod";

import type { StoredGatewayExecutionAssignment } from "./execution-store";
import type { WorkerSupervisor } from "./supervisor";
import { executionReportSchema, type ExecutionReport } from "./execution-report-store";

export type WorkerSessionScope = {
  workerSessionId: string;
  taskId: string;
  slotId: string;
  fencingEpoch: number;
};

export type GatewayExecutionAssignment = StoredGatewayExecutionAssignment;

const idSchema = z.string().regex(/^[a-f0-9]{32}$/u);
const taskIdSchema = z.string().trim().min(1).max(191);
const fencingEpochSchema = z.number().int().positive();
const mutationBaseSchema = z.object({
  taskId: taskIdSchema,
  slotId: idSchema,
  fencingEpoch: fencingEpochSchema,
}).strict();
const checkpointRefSchema = z.string().trim().min(1).max(512).refine((value) => (
  !value.startsWith("/")
  && !value.includes("\\")
  && !/^[a-z]:/iu.test(value)
  && value.split("/").every((part) => part !== "" && part !== "." && part !== "..")
), "Checkpoint reference must remain inside the task workspace");
const checkpointSchema = mutationBaseSchema.extend({
  checkpointRef: checkpointRefSchema,
  checkpoint: z.unknown(),
}).strict();
const completeSchema = mutationBaseSchema.extend({
  outcome: z.enum(["success", "failure"]),
}).strict();
const heartbeatSchema = mutationBaseSchema.extend({
  imageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u).optional(),
  imageReference: z.string().regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/u).optional(),
  imageVersionId: z.string().regex(/^[a-f0-9]{32}$/u).optional(),
  packageVersions: z.record(z.string().min(1).max(191), z.string().min(1).max(191)).optional(),
}).strict();

export type WorkerHeartbeatMutation = z.infer<typeof heartbeatSchema>;
export type WorkerCheckpointMutation = z.infer<typeof checkpointSchema>;
export type WorkerCompleteMutation = z.infer<typeof completeSchema>;
export type WorkerMutation = WorkerHeartbeatMutation | WorkerCheckpointMutation | WorkerCompleteMutation;

export async function handleWorkerHttpRequest(
  request: Request,
  dependencies: {
    supervisor: WorkerSupervisor;
    resolveSession: (token: string) => Promise<WorkerSessionScope | null>;
    /** 用引导令牌换取短期会话；引导令牌长期稳定，会话短期可续。 */
    exchangeSession?: (bootstrapToken: string) => Promise<{ token: string; expiresAt: string } | null>;
    /** 心跳时滑动续期，常驻 Worker 不会因为 TTL 到期而失效。 */
    renewSession?: (token: string) => Promise<{ expiresAt: string } | null>;
    resolveExecutionAssignment?: (session: WorkerSessionScope) => Promise<unknown | null>;
    issueExecutionModelKey: (input: {
      assignment: GatewayExecutionAssignment;
    }) => Promise<string>;
    reports?: {
      put(input: { taskId: string; slotId: string; report: unknown }): Promise<{ duplicate: boolean }>;
    };
    /**
     * 报告落库后的旁路回调。只做日志落盘等可观测性工作，
     * 抛错不得影响 Worker 收到的成功响应。
     */
    onReportStored?: (input: {
      taskId: string;
      slotId: string;
      report: Extract<ExecutionReport, { kind: "event" | "result" }>;
    }) => void;
    /** 完成门禁：结果报告只是执行证据，完成必须经网关调度状态机判定。 */
    completeTask?: (input: {
      taskId: string;
      slotId: string;
      fencingEpoch: number;
      outcome: "success" | "failure";
    }) => Promise<void>;
    /** 实跑版本核对：Worker 启动/心跳上报实际镜像 digest 与包版本，与冻结引用比对。 */
    verifyRuntimeVersion?: (input: {
      slotId: string;
      taskId: string;
      imageDigest?: string | null;
      imageReference?: string | null;
      imageVersionId?: string | null;
      packageVersions?: Record<string, string> | null;
    }) => Promise<void>;
    modelEntry?: string;
  },
): Promise<Response> {
  try {
    return await handleWorkerHttpRequestUnchecked(request, dependencies);
  } catch (failure) {
    return error(workerHttpStatus(failure), errorCode(failure));
  }
}

async function handleWorkerHttpRequestUnchecked(
  request: Request,
  dependencies: Parameters<typeof handleWorkerHttpRequest>[1],
): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  const authorization = request.headers.get("authorization") ?? "";
  const bearer = (/^Bearer\s+(.+)$/u.exec(authorization)?.[1] ?? "").trim();

  // 引导换会话：用长期稳定的引导令牌换短期会话，Worker 无需 K8s Secret 挂载。
  if (pathname === "/worker/session") {
    if (request.method !== "POST") return error(405, "method_not_allowed");
    if (!bearer.startsWith("htboot_")) return error(401, "worker_bootstrap_required");
    if (!dependencies.exchangeSession) return error(503, "worker_bootstrap_unavailable");
    const issued = await dependencies.exchangeSession(bearer);
    if (!issued) return error(401, "worker_bootstrap_unauthorized");
    return Response.json(issued, { headers: { "cache-control": "no-store" } });
  }

  const token = readBearerToken(request);
  if (!token) return error(401, "worker_session_required");
  const session = await dependencies.resolveSession(token);
  if (!session) return error(401, "worker_session_unauthorized");

  if (pathname === "/worker/claim") {
    if (request.method !== "GET") return error(405, "method_not_allowed");
    const gateway = await dependencies.supervisor.assignmentForTask({
      taskId: session.taskId,
      modelEntry: dependencies.modelEntry ?? "https://platform.internal/gateway/model",
      fencingEpoch: session.fencingEpoch,
    });
    if (!dependencies.resolveExecutionAssignment) {
      throw workerHttpError("gateway_execution_assignment_unavailable", "Gateway execution assignment is unavailable");
    }
    const assignment = await dependencies.resolveExecutionAssignment(session);
    if (!assignment) {
      throw workerHttpError("gateway_execution_assignment_unavailable", "Gateway execution assignment is unavailable");
    }
    validateExecutionAssignment(assignment, session, gateway.taskId, gateway.slotId);
    const modelKey = await dependencies.issueExecutionModelKey({ assignment });
    return Response.json({
      gateway,
      assignment: {
        ...assignment,
        executionCredentials: {
          ...assignment.executionCredentials,
          apiKey: modelKey,
        },
      },
    }, { headers: { "cache-control": "no-store" } });
  }

  if (pathname === "/worker/heartbeat" && request.method === "POST") {
    const mutation = await readMutation(request, "heartbeat");
    if (!scopeMatches(session, mutation)) return error(403, "worker_session_scope_mismatch");
    // 心跳即续期：常驻 Worker 的会话不应该因为 TTL 到期而失效。
    const renewed = dependencies.renewSession ? await dependencies.renewSession(token) : null;
    if (dependencies.verifyRuntimeVersion
      && (mutation.imageDigest !== undefined || mutation.packageVersions !== undefined)) {
      await dependencies.verifyRuntimeVersion({
        slotId: session.slotId,
        taskId: session.taskId,
        imageDigest: mutation.imageDigest ?? null,
        imageReference: mutation.imageReference ?? null,
        imageVersionId: mutation.imageVersionId ?? null,
        packageVersions: mutation.packageVersions ?? null,
      });
    }
    const lease = await dependencies.supervisor.resumeTask({
      taskId: session.taskId,
      fencingEpoch: session.fencingEpoch,
    });
    return Response.json({
      ok: true,
      lease: publicLease(lease),
      ...(renewed ? { sessionExpiresAt: renewed.expiresAt } : {}),
    }, { headers: { "cache-control": "no-store" } });
  }

  if (pathname === "/worker/checkpoint" && request.method === "POST") {
    const mutation = await readMutation(request, "checkpoint");
    if (!scopeMatches(session, mutation)) return error(403, "worker_session_scope_mismatch");
    if (!("checkpointRef" in mutation)) return error(400, "worker_checkpoint_invalid");
    const lease = await dependencies.supervisor.checkpointTask({
      taskId: session.taskId,
      slotId: session.slotId,
      fencingEpoch: session.fencingEpoch,
      checkpointRef: mutation.checkpointRef,
      checkpoint: mutation.checkpoint,
    });
    return Response.json({ ok: true, lease: publicLease(lease) }, { headers: { "cache-control": "no-store" } });
  }

  if (pathname === "/worker/reports" && request.method === "POST") {
    if (!dependencies.reports) throw workerHttpError("worker_execution_reports_unavailable", "Execution reports are unavailable");
    const report = await readExecutionReport(request, session);
    const stored = await dependencies.reports.put({
      taskId: session.taskId,
      slotId: session.slotId,
      report,
    });
    // 落库成功后交给日志落盘器；重复报告不重复写日志文件。
    if (!stored.duplicate) {
      try {
        dependencies.onReportStored?.({ taskId: session.taskId, slotId: session.slotId, report });
      } catch {
        // 旁路可观测性失败不得影响 Worker 收到的成功响应。
      }
    }
    return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
  }

  if (pathname === "/worker/complete" && request.method === "POST") {
    const mutation = await readMutation(request, "complete");
    if (!scopeMatches(session, mutation)) return error(403, "worker_session_scope_mismatch");
    if (!("outcome" in mutation)) return error(400, "worker_completion_invalid");
    if (dependencies.completeTask) {
      await dependencies.completeTask({
        taskId: session.taskId,
        slotId: session.slotId,
        fencingEpoch: session.fencingEpoch,
        outcome: mutation.outcome,
      });
    } else {
      await dependencies.supervisor.releaseTask({
        taskId: session.taskId,
        fencingEpoch: session.fencingEpoch,
        reason: `worker_completed:${mutation.outcome}`,
      });
    }
    return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
  }

  if (["/worker/claim", "/worker/heartbeat", "/worker/checkpoint", "/worker/complete", "/worker/reports"].includes(pathname)) {
    return error(405, "method_not_allowed");
  }
  return error(404, "not_found");
}

export function parseWorkerMutation(kind: "heartbeat", value: unknown): WorkerHeartbeatMutation;
export function parseWorkerMutation(kind: "checkpoint", value: unknown): WorkerCheckpointMutation;
export function parseWorkerMutation(kind: "complete", value: unknown): WorkerCompleteMutation;
export function parseWorkerMutation(kind: "heartbeat" | "checkpoint" | "complete", value: unknown): WorkerMutation {
  const schema = kind === "heartbeat" ? heartbeatSchema : kind === "checkpoint" ? checkpointSchema : completeSchema;
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw workerHttpError("worker_mutation_invalid", "Worker mutation is invalid");
  return parsed.data;
}

async function readMutation(request: Request, kind: "heartbeat"): Promise<WorkerHeartbeatMutation>;
async function readMutation(request: Request, kind: "checkpoint"): Promise<WorkerCheckpointMutation>;
async function readMutation(request: Request, kind: "complete"): Promise<WorkerCompleteMutation>;
async function readMutation(
  request: Request,
  kind: "heartbeat" | "checkpoint" | "complete",
): Promise<WorkerMutation> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw workerHttpError("worker_content_type_required", "Worker mutation must use application/json");
  }
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    throw workerHttpError("worker_mutation_invalid", "Worker mutation is invalid");
  }
  if (kind === "heartbeat") return parseWorkerMutation(kind, value);
  if (kind === "checkpoint") return parseWorkerMutation(kind, value);
  return parseWorkerMutation(kind, value);
}

async function readExecutionReport(
  request: Request,
  session: WorkerSessionScope,
): Promise<ExecutionReport> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw workerHttpError("worker_content_type_required", "Worker report must use application/json");
  }
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    throw workerHttpError("worker_report_invalid", "Worker report is invalid");
  }
  const parsed = executionReportSchema.safeParse(value);
  if (!parsed.success || parsed.data.leaseGeneration !== session.fencingEpoch) {
    throw workerHttpError("worker_session_scope_mismatch", "Worker report is outside the authenticated session scope");
  }
  return parsed.data;
}

function scopeMatches(session: WorkerSessionScope, mutation: { taskId: string; slotId: string; fencingEpoch: number }): boolean {
  return session.taskId === mutation.taskId
    && session.slotId === mutation.slotId
    && session.fencingEpoch === mutation.fencingEpoch;
}

function publicLease(lease: import("./slot-state").SlotLease) {
  return {
    taskId: lease.taskId,
    slotId: lease.slotId,
    taskPath: lease.taskPath,
    checkpointRef: lease.checkpointRef,
    lifecycle: lease.lifecycle,
    health: lease.health,
    fencingEpoch: lease.fencingEpoch,
  };
}

function readBearerToken(request: Request): string | null {
  const authorization = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+([A-Za-z0-9._~-]{16,512})$/u.exec(authorization);
  return match?.[1] ?? null;
}

function error(status: number, code: string): Response {
  return Response.json({ ok: false, error: code }, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

function errorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : "gateway_worker_request_failed";
}

function workerHttpError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export function workerHttpStatus(error: unknown): number {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  if (code === "worker_mutation_invalid" || code === "worker_report_invalid" || code === "worker_content_type_required") return 400;
  if (code === "worker_runtime_version_report_invalid") return 400;
  if (code === "worker_session_scope_mismatch") return 403;
  if (code === "worker_runtime_image_drift"
    || code === "worker_runtime_package_drift"
    || code === "worker_image_drift_blocked") return 409;
  if (code === "stale_fencing_epoch"
    || code === "gateway_execution_assignment_invalid"
    || code === "gateway_execution_assignment_unavailable"
    || code === "gateway_execution_model_scope_invalid"
    || code === "gateway_execution_model_route_ambiguous"
    || code === "gateway_model_relay_not_configured"
    || code === "gateway_execution_report_conflict"
    || code === "worker_execution_reports_unavailable") return 409;
  return 500;
}

function validateExecutionAssignment(
  value: unknown,
  session: WorkerSessionScope,
  taskId: string,
  slotId: string,
): asserts value is GatewayExecutionAssignment {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw workerHttpError("gateway_execution_assignment_invalid", "Gateway execution assignment is invalid");
  }
  const assignment = value as Record<string, unknown>;
  const assignedSlot = assignment.slotId;
  const assignedTask = assignment.taskId;
  if (assignment.workerKind !== "linux"
    || typeof assignment.agentRunId !== "string"
    || !assignment.agentRunId.trim()
    || (assignedSlot !== undefined && assignedSlot !== slotId)
    || (assignedTask !== undefined && assignedTask !== taskId)
    || assignment.leaseGeneration !== session.fencingEpoch) {
    throw workerHttpError("gateway_execution_assignment_invalid", "Gateway execution assignment is invalid");
  }
}
