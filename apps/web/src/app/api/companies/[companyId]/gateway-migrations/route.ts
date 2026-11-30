import {
  dispatchGatewayMigrationBatch,
  listGatewayMigrationBatches,
  listGatewayMigrationProjects,
  prepareGatewayMigrationBatch,
  previewGatewayMigrationManifest,
  purgeGatewayMigrationBatch,
  rollbackGatewayMigrationBatch,
} from "@humanthread/db";
import { createHash } from "node:crypto";
import { z } from "zod";

import { resolveWorkerManagementScope } from "@/lib/orchestration/worker-resource-scope";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";

const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;
const digestSchema = z.string().regex(/^[a-f0-9]{32}$/u);

const prepareSchema = z.object({
  action: z.literal("prepare"),
  projectId: z.string().trim().min(1).max(64),
}).strict();

const dispatchSchema = z.object({
  action: z.literal("dispatch"),
  batchId: digestSchema,
}).strict();

const cleanupSchema = z.object({
  action: z.literal("cleanup"),
  batchId: digestSchema,
}).strict();

const rollbackSchema = z.object({
  action: z.literal("rollback"),
  batchId: digestSchema,
  reason: z.string().trim().min(1).max(500),
}).strict();

const actionSchema = z.discriminatedUnion("action", [
  prepareSchema,
  dispatchSchema,
  cleanupSchema,
  rollbackSchema,
]);

export async function GET(
  request: Request,
  context: { params: Promise<{ companyId: string }> },
): Promise<Response> {
  try {
    const { companyId } = await context.params;
    const actor = await resolveWorkbenchApiActor(request);
    await resolveWorkerManagementScope({ userId: actor.userId, companyId });
    const projectId = new URL(request.url).searchParams.get("projectId") ?? undefined;
    const batches = await listGatewayMigrationBatches({ companyId, ...(projectId ? { projectId } : {}) });
    const [manifest, projects] = await Promise.all([
      projectId ? previewGatewayMigrationManifest({ companyId, projectId }) : Promise.resolve(null),
      listGatewayMigrationProjects({ companyId }),
    ]);
    return Response.json({ batches, manifest, projects }, { headers: NO_STORE_HEADERS });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ companyId: string }> },
): Promise<Response> {
  try {
    const { companyId } = await context.params;
    const actor = await resolveWorkbenchApiActor(request);
    await resolveWorkerManagementScope({ userId: actor.userId, companyId });
    const input = actionSchema.parse(await request.json());
    const now = new Date();
    if (input.action === "prepare") {
      const batch = await prepareGatewayMigrationBatch({
        companyId,
        projectId: input.projectId,
        actorUserId: actor.userId,
        commandId: commandIdFor(["prepare", companyId, input.projectId, actor.userId]),
        now,
      });
      return Response.json({ batch }, { status: 201, headers: NO_STORE_HEADERS });
    }
    if (input.action === "dispatch") {
      const batch = await dispatchGatewayMigrationBatch({
        batchId: input.batchId,
        companyId,
        actorUserId: actor.userId,
        commandId: commandIdFor(["dispatch", companyId, input.batchId, actor.userId]),
        now,
      });
      return Response.json({ batch }, { headers: NO_STORE_HEADERS });
    }
    if (input.action === "cleanup") {
      const batch = await purgeGatewayMigrationBatch({
        batchId: input.batchId,
        companyId,
        actorUserId: actor.userId,
        commandId: commandIdFor(["cleanup", companyId, input.batchId, actor.userId]),
        now,
      });
      return Response.json({ batch }, { headers: NO_STORE_HEADERS });
    }
    const batch = await rollbackGatewayMigrationBatch({
      batchId: input.batchId,
      companyId,
      actorUserId: actor.userId,
      commandId: commandIdFor(["rollback", companyId, input.batchId, actor.userId, input.reason]),
      reason: input.reason,
      now,
    });
    return Response.json({ batch }, { headers: NO_STORE_HEADERS });
  } catch (error) {
    return failure(error);
  }
}

function commandIdFor(parts: string[]): string {
  return createHash("md5").update(parts.join("\0")).digest("hex");
}

function failure(error: unknown): Response {
  if (error instanceof z.ZodError) {
    return Response.json({
      errorCode: "validation_failed",
      message: "迁移参数无效，请检查后重试。",
    }, { status: 400, headers: NO_STORE_HEADERS });
  }
  const code = typeof error === "object" && error && "code" in error
    ? String((error as { code: unknown }).code)
    : "migration_failed";
  const status = code === "migration_batch_not_found" || code === "migration_project_not_found"
    ? 404
    : code === "migration_cleanup_blocked" || code === "migration_batch_in_progress"
      ? 409
      : 400;
  return Response.json({ errorCode: code, message: migrationMessage(code) }, { status, headers: NO_STORE_HEADERS });
}

function migrationMessage(code: string): string {
  return ({
    migration_project_not_found: "项目不存在或不属于当前公司。",
    migration_batch_not_found: "迁移批次不存在。",
    migration_batch_in_progress: "迁移批次正在处理中，请稍后刷新。",
    migration_cleanup_blocked: "网关回执、重启回读或备份恢复验证未通过，暂不能清理旧密文。",
    migration_gateway_offline: "执行网关当前不在线，请先恢复网关连接。",
    gateway_project_not_bound: "项目尚未绑定唯一的活动执行网关 HA 组。",
    gateway_project_binding_ambiguous: "项目存在多个活动网关绑定，需先收敛为唯一绑定。",
    migration_legacy_secret_missing: "存在缺少旧密文的条目，需先补齐后再迁移。",
    migration_nothing_to_migrate: "当前项目没有需要迁移的模型站点、路由或环境凭证。",
    migration_receipt_mismatch: "网关回执与批次不一致，已停止迁移。",
    migration_receipt_required: "尚未收到有效网关回执。",
    migration_backup_failed: "网关备份恢复验证失败，已停止迁移。",
    validation_failed: "迁移参数无效，请检查后重试。",
  } as Record<string, string>)[code] ?? "迁移操作失败，请稍后重试。";
}
