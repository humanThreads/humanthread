import { NextResponse } from "next/server";
import { z } from "zod";
import {
  addProjectMember,
  removeProjectMember,
} from "@/lib/workbench/workbench-project-member-commands";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

const id = z.string().trim().min(1).max(96);
const memberActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("add"),
    userId: id,
    role: z.enum(["maintainer", "contributor", "viewer"]),
  }).strict(),
  z.object({ type: z.literal("remove"), membershipId: id }).strict(),
]);

function errorResponse(error: unknown) {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  const message = error instanceof Error ? error.message : "";
  const status = message === "Workbench API authentication required"
    ? 401
    : code === "authorization_denied" || message.includes("access denied")
      ? 403
      : code === "not_found"
        ? 404
        : code === "validation_failed"
          ? 400
          : 500;
  if (status === 500) return NextResponse.json({ ok: false, code: "internal_error", error: "Project member command failed" }, { status });
  return NextResponse.json({ ok: false, code: code || (status === 403 ? "authorization_denied" : "invalid_request"), error: message || "Project member command failed" }, { status });
}

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    const body = await request.json() as Record<string, unknown>;
    const action = memberActionSchema.safeParse(body.action);
    if (!action.success) return NextResponse.json({ ok: false, code: "validation_failed", error: "Invalid Project member command" }, { status: 400 });
    const { projectId } = await context.params;
    const actor = await resolveWorkbenchApiActor(request);
    const result = action.data.type === "add"
      ? await addProjectMember({ projectId, actorUserId: actor.userId, userId: action.data.userId, role: action.data.role })
      : await removeProjectMember({ projectId, actorUserId: actor.userId, membershipId: action.data.membershipId });
    return NextResponse.json({ ok: true, result });
  } catch (error) {
    return errorResponse(error);
  }
}
