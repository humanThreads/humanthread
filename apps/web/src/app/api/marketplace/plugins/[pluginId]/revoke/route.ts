import { prisma, revokeMarketplacePlugin } from "@humanthread/db";
import { NextResponse } from "next/server";

import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";

export async function POST(request: Request, context: { params: Promise<{ pluginId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const user = await prisma.user.findUnique({ where: { id: actor.userId }, select: { isSiteAdmin: true } });
    if (!user?.isSiteAdmin) return NextResponse.json({ ok: false, errorCode: "marketplace_admin_required" }, { status: 403 });
    const { pluginId } = await context.params;
    const body = await request.json().catch(() => ({})) as { reason?: unknown };
    await revokeMarketplacePlugin({ pluginId, actorUserId: actor.userId, reason: String(body.reason ?? "") });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ ok: false, errorCode: error && typeof error === "object" && "code" in error ? String(error.code) : "marketplace_revoke_failed" }, { status: 400 });
  }
}
