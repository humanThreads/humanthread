import { NextResponse } from "next/server";
import { z } from "zod";
import { listProjectEnvironmentSecrets } from "@humanthread/db";
import { resolveWorkbenchApiActor } from "../../../../../lib/workbench/workbench-api-session";

function errorResponse(error: unknown): Response {
  const message = error instanceof Error ? error.message : "项目环境凭证操作失败";
  const code = error && typeof error === "object" && typeof Reflect.get(error, "code") === "string"
    ? String(Reflect.get(error, "code"))
    : "request_failed";
  const status = message === "Workbench API authentication required"
    ? 401
    : code === "repository_credential_managed"
      ? 409
      : /access denied|not authorized|unauthorized|权限/iu.test(message)
        ? 403
        : 400;
  return NextResponse.json({ ok: false, ...(code === "request_failed" ? {} : { code }), error: message }, { status });
}

export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { projectId } = await context.params;
    return NextResponse.json({ ok: true, result: await listProjectEnvironmentSecrets({ projectId, actorUserId: actor.userId }) });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }) {
  await context.params;
  return retiredResponse();
}

export async function PUT(request: Request, context: { params: Promise<{ projectId: string }> }) {
  await context.params;
  return retiredResponse();
}

function retiredResponse(): Response {
  return NextResponse.json({
    ok: false,
    code: "legacy_worker_path_retired",
    error: "项目凭证值已迁移到本地执行网关管理，请从项目执行网关进入凭证中心。",
  }, { status: 410 });
}
