import { getGatewayReleaseConfig, updateGatewayReleaseConfig } from "@/lib/local-gateway/release-config";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";

const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;

export async function GET(request: Request): Promise<Response> {
  try {
    await resolveWorkbenchApiActor(request);
    const config = await getGatewayReleaseConfig();
    if (!config) {
      return Response.json({
        errorCode: "gateway_release_not_published",
        message: "尚未发布可安装的网关镜像",
      }, { status: 503, headers: NO_STORE_HEADERS });
    }
    return Response.json({ config }, { headers: NO_STORE_HEADERS });
  } catch (error) {
    return failure(error);
  }
}

export async function PUT(request: Request): Promise<Response> {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const body = await request.json() as { config?: unknown };
    const config = await updateGatewayReleaseConfig({
      userId: actor.userId,
      config: body.config,
    });
    return Response.json({ config }, { headers: NO_STORE_HEADERS });
  } catch (error) {
    return failure(error);
  }
}

function failure(error: unknown): Response {
  const message = error instanceof Error ? error.message : "网关发布配置请求失败";
  const unauthorized = message === "Workbench API authentication required";
  const forbidden = /administrator permission/iu.test(message);
  return Response.json({
    errorCode: unauthorized ? "unauthorized" : forbidden ? "authorization_denied" : "validation_failed",
    message,
  }, {
    status: unauthorized ? 401 : forbidden ? 403 : 400,
    headers: NO_STORE_HEADERS,
  });
}
