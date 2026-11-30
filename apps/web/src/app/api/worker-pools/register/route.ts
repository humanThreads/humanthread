import {
  authenticateWorkerPoolBootstrapToken,
  createWorkerPoolSession,
  supersedeWorkerProcessRuns,
  WORKER_POOL_SESSION_DURATION_MS,
} from "@humanthread/db";
import { workerPoolRegistrationSchema } from "@humanthread/shared";

export async function POST(request: Request): Promise<Response> {
  try {
    const bootstrapToken = request.headers.get("x-worker-pool-token")?.trim();
    if (!bootstrapToken) {
      return errorResponse(401, "worker_pool_unauthorized", "Worker pool token is required");
    }
    const registration = workerPoolRegistrationSchema.parse(await request.json());
    const now = new Date();
    const pool = await authenticateWorkerPoolBootstrapToken({
      token: bootstrapToken,
      now,
    });
    if (registration.poolName !== undefined && registration.poolName !== pool.displayName) {
      return errorResponse(400, "worker_pool_configuration_required", "Worker pool name does not match the bootstrap token");
    }
    const session = await createWorkerPoolSession({
      poolId: pool.id,
      instanceId: registration.instanceId,
      ...(registration.poolName === undefined ? {} : { poolName: registration.poolName }),
      runtime: registration.runtime,
      ...(registration.taskGroupName === undefined ? {} : { taskGroupName: registration.taskGroupName }),
      capabilities: {
        ...registration.capabilities,
        ...(registration.pluginCapabilities.length > 0
          ? { pluginCapabilities: registration.pluginCapabilities }
          : {}),
        assetKinds: registration.assetKinds,
        secretScopes: registration.secretScopes,
      },
      ...(registration.resources === undefined ? {} : { resources: registration.resources }),
      networkPolicies: registration.networkPolicies,
      requestedConcurrency: registration.requestedConcurrency,
      processEpoch: registration.processEpoch,
      ...(registration.codexProfile === undefined ? {} : { codexProfile: registration.codexProfile }),
      ...(registration.codexVersion === undefined ? {} : { codexVersion: registration.codexVersion }),
      now,
      expiresAt: new Date(now.getTime() + WORKER_POOL_SESSION_DURATION_MS),
    });
    if (
      session.previousProcessEpoch !== null
      && session.previousProcessEpoch !== registration.processEpoch
    ) {
      // 同一 instanceId 换了进程世代：旧世代的在途 run 必须立刻失效，
      // 不能等租约或会话 TTL。收敛是后台工作，注册响应先回到 Worker。
      void supersedeWorkerProcessRuns({
        workerPoolId: pool.id,
        instanceId: registration.instanceId,
        previousProcessEpoch: session.previousProcessEpoch,
        occurredAt: now,
      }).catch((error: unknown) => {
        console.error("worker_process_supersede_failed", {
          instanceId: registration.instanceId,
          errorCode: errorCode(error),
        });
      });
    }
    return Response.json({
      poolId: pool.id,
      sessionId: session.sessionId,
      sessionToken: session.sessionToken,
      expiresAt: session.expiresAt.toISOString(),
    });
  } catch (error) {
    const code = errorCode(error);
    return errorResponse(
      code === "worker_pool_unauthorized" ? 401 : 400,
      code ?? "validation_failed",
      error instanceof Error ? error.message : "Worker pool registration failed",
    );
  }
}

function errorCode(error: unknown): string | null {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : null;
}

function errorResponse(status: number, errorCode: string, message: string): Response {
  return Response.json({ errorCode, message }, { status });
}
