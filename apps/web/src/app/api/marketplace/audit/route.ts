import { listMarketplaceAudit, prisma } from "@humanthread/db";
import { NextResponse } from "next/server";

import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const user = await prisma.user.findUnique({ where: { id: actor.userId }, select: { isSiteAdmin: true } });
    if (!user?.isSiteAdmin) return NextResponse.json({ ok: false, errorCode: "marketplace_admin_required" }, { status: 403 });
    const pluginId = new URL(request.url).searchParams.get("pluginId") ?? undefined;
    return NextResponse.json({ ok: true, audit: await listMarketplaceAudit(pluginId ? { pluginId } : {}) });
  } catch {
    return NextResponse.json({ ok: false, errorCode: "marketplace_audit_failed" }, { status: 500 });
  }
}
