import { NextResponse } from "next/server";
import { loadCandidateTeamPaths, listProjectMemberCandidates } from "@/lib/workbench/workbench-project-member-commands";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    const actor = await resolveWorkbenchApiActor(request);
    const { projectId } = await context.params;
    const query = new URL(request.url).searchParams.get("q")?.trim() ?? "";
    // Team paths are additive context; a missing organisation table must not
    // break member management, so the loader degrades to empty teams.
    let subjectTeams: Parameters<typeof listProjectMemberCandidates>[0]["subjectTeams"];
    try {
      // Imported lazily so tests that mock the command module never construct a
      // real Prisma client, and so a missing organisation table degrades quietly.
      const { prisma } = await import("@humanthread/db");
      const project = await prisma.project.findUnique({ where: { id: projectId }, select: { spaceId: true } });
      if (project?.spaceId) subjectTeams = await loadCandidateTeamPaths(prisma as never, { spaceId: project.spaceId });
    } catch {
      subjectTeams = undefined;
    }
    const candidates = await listProjectMemberCandidates({ projectId, actorUserId: actor.userId, query, ...(subjectTeams ? { subjectTeams } : {}) });
    return NextResponse.json({ ok: true, candidates });
  } catch (error) {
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
    return NextResponse.json({ ok: false, code: code || "invalid_request", error: status === 500 ? "Project member candidates failed" : message || "Project member candidates failed" }, { status });
  }
}
