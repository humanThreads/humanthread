import { authenticateGatewayPlatformRequest } from "@/lib/local-gateway/platform-auth";
import { completeTunnelRequest } from "@/lib/local-gateway/tunnel";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const body = await request.clone().text();
  const auth = await authenticateGatewayPlatformRequest({ request, body });
  if (!auth.ok) return Response.json({ ok: false, errorCode: auth.code }, { status: auth.code === "gateway_not_found" ? 403 : 401 });
  const payload = JSON.parse(body) as { id?: unknown; status?: unknown; headers?: unknown; bodyBase64?: unknown };
  if (typeof payload.id !== "string" || typeof payload.status !== "number" || !Number.isInteger(payload.status)) {
    return Response.json({ ok: false, errorCode: "tunnel_result_invalid" }, { status: 400 });
  }
  const headers = payload.headers && typeof payload.headers === "object" && !Array.isArray(payload.headers)
    ? Object.fromEntries(Object.entries(payload.headers as Record<string, unknown>).filter(([, value]) => typeof value === "string"))
    : {};
  const bytes = typeof payload.bodyBase64 === "string" ? Buffer.from(payload.bodyBase64, "base64") : new Uint8Array();
  const accepted = await completeTunnelRequest({ gatewayId: auth.gatewayId, id: payload.id, status: payload.status, headers: headers as Record<string, string>, body: bytes });
  return Response.json({ ok: accepted }, { status: accepted ? 200 : 409 });
}
