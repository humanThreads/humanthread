import { NextResponse } from "next/server";

import { readAuthorizedTuiPageInteraction } from "@/lib/tui-page-interactions/page-interactions";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";

const NO_STORE_HEADERS = {
  "cache-control": "private, no-store, max-age=0",
  vary: "Cookie",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
};

type Context = { params: Promise<{ interactionId: string }> };

/**
 * Reads page-interaction metadata for a project member. Non-members receive the
 * same 404 as a missing interaction so the URL cannot be used to probe state.
 */
export async function GET(request: Request, context: Context): Promise<Response> {
  let actor: { userId: string };
  try {
    actor = await resolveWorkbenchApiActor(request);
  } catch {
    return NextResponse.json({ ok: false, errorCode: "unauthorized" }, { status: 401, headers: NO_STORE_HEADERS });
  }
  const { interactionId } = await context.params;
  try {
    const interaction = await readAuthorizedTuiPageInteraction({ interactionId, userId: actor.userId });
    if (!interaction) {
      return NextResponse.json({ ok: false, errorCode: "not_found" }, { status: 404, headers: NO_STORE_HEADERS });
    }
    return NextResponse.json({ ok: true, interaction }, { headers: NO_STORE_HEADERS });
  } catch {
    return NextResponse.json({ ok: false, errorCode: "not_found" }, { status: 404, headers: NO_STORE_HEADERS });
  }
}
