import { NextResponse } from "next/server";
import { prisma } from "@humanthread/db";

import {
  assertCanReadDocument,
} from "@humanthread/db";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

function errorResponse(error: unknown) {
  const message = error instanceof Error ? error.message : "Unknown document error";
  const status = message === "Workbench API authentication required"
    ? 401
    : /access denied/i.test(message)
      ? 403
      : /not found/i.test(message)
        ? 404
        : 400;
  return NextResponse.json({ ok: false, error: message }, { status });
}

/** Returns one revision body on demand.
 *
 * The revision list is rendered from metadata only (version, source, time).
 * A document can carry hundreds of KB across its history, so the body of a
 * version is fetched only when the reader actually opens it.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ documentId: string; revisionId: string }> },
) {
  const { documentId, revisionId } = await context.params;

  try {
    const actor = await resolveWorkbenchApiActor(request);
    await assertCanReadDocument({ userId: actor.userId, documentId });

    const revision = await prisma.documentRevision.findFirst({
      where: { id: revisionId, documentId },
      select: {
        id: true,
        documentId: true,
        version: true,
        contentMarkdown: true,
        source: true,
        createdAt: true,
        createdById: true,
      },
    });
    if (!revision) {
      return NextResponse.json({ ok: false, error: "Revision not found" }, { status: 404 });
    }

    return NextResponse.json({ ok: true, revision: { ...revision, contentLoaded: true } });
  } catch (error) {
    return errorResponse(error);
  }
}
