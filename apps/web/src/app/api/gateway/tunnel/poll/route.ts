import { authenticateGatewayPlatformRequest } from "@/lib/local-gateway/platform-auth";
import { takeTunnelRequest } from "@/lib/local-gateway/tunnel";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const auth = await authenticateGatewayPlatformRequest({ request, body: "" });
  if (!auth.ok) return Response.json({ ok: false, errorCode: auth.code }, { status: auth.code === "gateway_not_found" ? 403 : 401 });
  const next = await takeTunnelRequest(auth.gatewayId);
  if (!next) return Response.json({ ok: true, request: null }, { headers: { "cache-control": "no-store" } });
  return Response.json({
    ok: true,
    request: {
      id: next.id,
      method: next.method,
      path: next.path,
      headers: next.headers,
      bodyBase64: next.body ? Buffer.from(next.body).toString("base64") : null,
    },
  }, { headers: { "cache-control": "no-store" } });
}
