import type { ModelRelay } from "./model-relay";
import {
  handleWorkerHttpRequest,
  workerHttpStatus,
  type GatewayExecutionAssignment,
  type WorkerSessionScope,
} from "../worker/worker-http";
import type { WorkerSupervisor } from "../worker/supervisor";
import type { ExecutionReport, ExecutionReportStore } from "../worker/execution-report-store";

export interface GatewayHttpDependencies {
  modelRelay: ModelRelay | null;
  models: readonly string[];
  worker?: {
    supervisor: WorkerSupervisor;
    resolveSession: (token: string) => Promise<WorkerSessionScope | null>;
    resolveExecutionAssignment?: (session: WorkerSessionScope) => Promise<GatewayExecutionAssignment | null>;
    exchangeSession?: (bootstrapToken: string) => Promise<{ token: string; expiresAt: string } | null>;
    renewSession?: (token: string) => Promise<{ expiresAt: string } | null>;
    issueExecutionModelKey: (input: {
      assignment: GatewayExecutionAssignment;
    }) => Promise<string>;
    reports?: Pick<ExecutionReportStore, "put">;
    /** 报告落库后的旁路回调（日志落盘等可观测性工作，抛错不影响 Worker 响应）。 */
    onReportStored?: (input: {
      taskId: string;
      slotId: string;
      report: Extract<ExecutionReport, { kind: "event" | "result" }>;
    }) => void;
    completeTask?: (input: {
      taskId: string;
      slotId: string;
      fencingEpoch: number;
      outcome: "success" | "failure";
    }) => Promise<void>;
    verifyRuntimeVersion?: (input: {
      slotId: string;
      taskId: string;
      imageDigest?: string | null;
      imageReference?: string | null;
      imageVersionId?: string | null;
      packageVersions?: Record<string, string> | null;
    }) => Promise<void>;
    modelEntry?: string;
  };
}

export async function handleGatewayHttpRequest(
  request: Request,
  dependencies: GatewayHttpDependencies,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/worker/")) {
    if (!dependencies.worker) return errorResponse(503, "gateway_worker_not_configured");
    return handleWorkerHttpRequest(request, dependencies.worker);
  }
  if (url.pathname === "/v1/responses" || url.pathname === "/v1/messages") {
    if (request.method !== "POST") return errorResponse(405, "method_not_allowed");
    if (!dependencies.modelRelay) return errorResponse(503, "gateway_model_relay_not_configured");
    return dependencies.modelRelay.handle(request);
  }
  if (url.pathname === "/v1/models") {
    if (request.method !== "GET") return errorResponse(405, "method_not_allowed");
    return Response.json({
      object: "list",
      data: dependencies.models.map((model) => ({
        id: model,
        object: "model",
        owned_by: "humanthread",
      })),
    }, { headers: { "cache-control": "no-store" } });
  }
  return errorResponse(404, "not_found");
}

function errorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : "gateway_worker_request_failed";
}

function errorResponse(status: number, error: string): Response {
  return Response.json({ ok: false, error }, {
    status,
    headers: { "cache-control": "no-store" },
  });
}
