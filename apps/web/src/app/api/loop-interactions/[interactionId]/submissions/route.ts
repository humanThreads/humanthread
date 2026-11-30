import { NextResponse } from "next/server";
import { z } from "zod";

import { submitTuiPageInteraction } from "@/lib/tui-page-interactions/page-interactions";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";

const submissionSchema = z.object({
  reviewCommandId: z.string().trim().min(1).max(128).optional(),
  submissionId: z.string().trim().min(1).max(128),
  answers: z.record(z.string(), z.array(z.string().max(4_000)).max(32)).default({}),
  body: z.string().max(20_000).default(""),
}).strict();

const NO_STORE_HEADERS = {
  "cache-control": "private, no-store, max-age=0",
  vary: "Cookie",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
};

type Context = { params: Promise<{ interactionId: string }> };

/**
 * Records one page submission. Success here means "queued for TUI delivery",
 * not "Loop resumed": the Worker must still acknowledge the callback.
 */
export async function POST(request: Request, context: Context): Promise<Response> {
  let actor: { userId: string };
  try {
    actor = await resolveWorkbenchApiActor(request);
  } catch {
    return NextResponse.json({ ok: false, errorCode: "unauthorized" }, { status: 401, headers: NO_STORE_HEADERS });
  }
  const { interactionId } = await context.params;
  let body: z.infer<typeof submissionSchema>;
  try {
    body = submissionSchema.parse(await request.json());
  } catch {
    return NextResponse.json({ ok: false, errorCode: "validation_failed" }, { status: 400, headers: NO_STORE_HEADERS });
  }
  try {
    const result = await submitTuiPageInteraction({
      interactionId,
      userId: actor.userId,
      submissionId: body.submissionId,
      answers: body.answers,
      body: body.body,
      ...(body.reviewCommandId === undefined ? {} : {reviewCommandId: body.reviewCommandId}),
    });
    return NextResponse.json({ ok: true, result }, { headers: NO_STORE_HEADERS });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "validation_failed";
    const status = code === "not_found" ? 404 : code === "unauthorized" ? 401 : code === "interaction_submission_pending" ? 409 : 400;
    return NextResponse.json({ ok: false, errorCode: code }, { status, headers: NO_STORE_HEADERS });
  }
}
