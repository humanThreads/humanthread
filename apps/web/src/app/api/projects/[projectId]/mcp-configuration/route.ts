import { NextResponse } from "next/server";
import { z } from "zod";
import { assertCanReadProject, listProjectEnvironmentSecrets, prisma } from "@humanthread/db";
import { projectMcpConfigurationSchema, projectMcpSecretNames } from "@humanthread/shared";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";
import { updateWorkbenchProjectMcpConfiguration } from "@/lib/workbench/workbench-project-commands";

// `configuration` is the current page contract. `mcpConfiguration` remains
// accepted so older clients that mirrored the generic project PATCH payload
// keep working instead of receiving an empty response.
const updateMcpConfigurationSchema = z.object({
  expectedVersion: z.number().int().positive(),
  configuration: z.unknown(),
}).strict();

const legacyUpdateMcpConfigurationSchema = z.object({
  expectedVersion: z.number().int().positive(),
  mcpConfiguration: z.unknown(),
}).strict();

function errorResponse(error: unknown): Response {
  const message = error instanceof Error ? error.message : "项目 MCP 配置读取失败";
  const code = error && typeof error === "object" && typeof Reflect.get(error, "code") === "string"
    ? String(Reflect.get(error, "code"))
    : "request_failed";
  const status = message === "Workbench API authentication required"
    ? 401
    : /access denied|not authorized|unauthorized|权限/iu.test(message)
      ? 403
      : code === "not_found"
        ? 404
        : code === "version_conflict"
          ? 409
          : code === "validation_failed"
            ? 400
            : 500;
  if (status === 500) {
    return NextResponse.json({ ok: false, code: "internal_error", error: "项目 MCP 配置请求失败" }, { status });
  }
  return NextResponse.json({ ok: false, ...(code === "request_failed" ? {} : { code }), error: message }, { status });
}

/**
 * Returns the stored MCP configuration plus the *status* of every referenced
 * credential. Secret values never leave the platform through this route: the
 * page only needs to know whether a reference is configured or missing.
 */
export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { projectId } = await context.params;
    await assertCanReadProject({ userId: actor.userId, projectId });
    const [project, secrets] = await Promise.all([
      prisma.project.findUnique({ where: { id: projectId }, select: { mcpConfiguration: true } }),
      listProjectEnvironmentSecrets({ projectId, actorUserId: actor.userId }),
    ]);
    if (!project) throw Object.assign(new Error("Project not found"), { code: "not_found" });
    const parsed = projectMcpConfigurationSchema.safeParse(project.mcpConfiguration);
    const configuration = parsed.success ? parsed.data : null;
    const configured = new Set(secrets.filter((secret) => secret.status === "configured").map((secret) => secret.name));
    const referenced = configuration ? projectMcpSecretNames(configuration) : [];
    return NextResponse.json({
      ok: true,
      result: {
        configuration,
        configurationInvalid: !parsed.success && project.mcpConfiguration !== null && project.mcpConfiguration !== undefined,
        secrets: referenced.map((name) => ({ name, status: configured.has(name) ? "configured" : "missing" })),
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PATCH(request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { projectId } = await context.params;
    const rawBody: unknown = await request.json();
    const parsed = updateMcpConfigurationSchema.safeParse(rawBody);
    const legacyParsed = parsed.success ? null : legacyUpdateMcpConfigurationSchema.safeParse(rawBody);
    const configuration = parsed.success
      ? parsed.data.configuration
      : legacyParsed?.success
        ? legacyParsed.data.mcpConfiguration
        : null;
    const expectedVersion = parsed.success
      ? parsed.data.expectedVersion
      : legacyParsed?.success
        ? legacyParsed.data.expectedVersion
        : null;
    if (configuration === null || expectedVersion === null) {
      return NextResponse.json({ ok: false, code: "validation_failed", error: "项目 MCP 配置请求无效" }, { status: 400 });
    }
    const result = await updateWorkbenchProjectMcpConfiguration({
      userId: actor.userId,
      projectId,
      expectedVersion,
      configuration,
    });
    return NextResponse.json({ ok: true, result });
  } catch (error) {
    return errorResponse(error);
  }
}
