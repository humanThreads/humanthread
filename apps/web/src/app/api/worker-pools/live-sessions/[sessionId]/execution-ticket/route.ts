import { z } from "zod";
import { authenticateWorkerPoolSession, prisma } from "@humanthread/db";
import { createLiveSessionTicket } from "@/lib/live-session/live-session-ticket";
import { getWorkbenchSiteSettings } from "@/lib/workbench/workbench-site-settings";

const bodySchema = z.object({
  poolId: z.string().regex(/^[a-f0-9]{32}$/u),
}).strict();

const sessionIdSchema = z.string().regex(/^[a-f0-9]{32}$/u);

/**
 * Mints a short-lived execution ticket for one of the pool's LiveSessions.
 *
 * The ticket handed out at claim time expires after 60 seconds, so a Worker
 * whose relay socket drops later could never re-attach and the browser would
 * show "执行节点暂时离线" forever. Reconnect must therefore ask for a fresh
 * ticket, and this endpoint is the only place allowed to answer that.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
): Promise<Response> {
  try {
    const sessionToken = request.headers.get("x-worker-pool-session")?.trim();
    if (!sessionToken) return errorResponse(401, "worker_pool_unauthorized", "Worker pool session is required");
    const [{ sessionId }, body] = await Promise.all([
      context.params,
      request.json().then((value) => bodySchema.parse(value)),
    ]);
    const now = new Date();
    const session = await authenticateWorkerPoolSession({ poolId: body.poolId, sessionToken, now });
    const id = sessionIdSchema.parse(sessionId);

    const live = await prisma.liveSession.findFirst({
      where: {
        id,
        targetWorkerPoolId: session.workerPoolId,
        targetType: "worker_pool",
        kind: "worker",
        status: { in: ["starting", "running", "detached"] },
        expiresAt: { gt: now },
      },
      select: { id: true },
    });
    if (!live) return errorResponse(404, "live_session_not_found", "Live session is no longer active");

    const { siteBaseUrl } = await getWorkbenchSiteSettings();
    const relay = new URL("/live-session/execution", siteBaseUrl);
    if (relay.protocol !== "https:" && relay.protocol !== "http:") {
      return errorResponse(400, "live_session_gateway_unavailable", "Live relay URL must use HTTP(S)");
    }
    relay.protocol = relay.protocol === "https:" ? "wss:" : "ws:";
    const ticket = createLiveSessionTicket({ sessionId: live.id, kind: "execution", now });
    relay.searchParams.set("sessionId", live.id);
    relay.searchParams.set("ticket", ticket.token);

    return Response.json({
      ok: true,
      result: {
        relayUrl: relay.toString(),
        authorization: ticket.token,
        expiresAt: ticket.expiresAt.toISOString(),
      },
    });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : "validation_failed";
    return errorResponse(400, code, error instanceof Error ? error.message : "Execution ticket request failed");
  }
}

function errorResponse(status: number, code: string, message: string): Response {
  return Response.json({ ok: false, errorCode: code, message }, { status });
}
