import { withDatabaseRoute } from "@humanthread/db";
import { NextResponse } from "next/server";
import { readTaskDetailCollection } from "@/lib/tasks/task-detail-collections";
import { parseTaskCollectionRequest } from "@/lib/tasks/task-detail-pagination";
import { taskApiErrorResponse } from "@/lib/tasks/task-api";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export async function GET(request: Request, context: { params: Promise<{ taskId: string; collection: string }> }) {
  return withDatabaseRoute("GET /api/tasks/[taskId]/collections/[collection]", async () => {
    try {
      const actor = await resolveWorkbenchApiActor(request);
      const { taskId, collection } = await context.params;
      const params = new URL(request.url).searchParams;
      const parsed = parseTaskCollectionRequest(collection, params);
      const page = await readTaskDetailCollection({ userId: actor.userId, taskId, collection: parsed.collection,
        limit: parsed.limit, includeArchived: parsed.includeArchived,
        ...(params.has("cursor") ? { cursor: params.get("cursor")! } : {}),
      });
      return NextResponse.json({ ok: true, ...page });
    } catch (error) { return taskApiErrorResponse(error); }
  });
}
