import { NextResponse } from "next/server";

import { getWorkbenchCompanyFilters } from "../../../../lib/workbench/workbench-companies";
import {
  buildWorkbenchNotificationFeed,
  collectWorkbenchNotificationIds,
  listAccessibleLoopNotificationIntents,
  markAccessibleLoopNotificationIntentsRead,
} from "../../../../lib/workbench/workbench-notifications";
import { markWorkbenchNotificationsRead } from "../../../../lib/workbench/workbench-notification-state";
import { listAccessibleProjectDocuments } from "../../../../lib/workbench/workbench-documents";
import { getWorkbenchOverview } from "../../../../lib/workbench/workbench-overview";
import { resolveWorkbenchSession } from "../../../../lib/workbench/workbench-session";
import {
  WORKBENCH_SPACE_COOKIE,
  getWorkbenchSelectedSpaceFilter,
} from "../../../../lib/workbench/workbench-space-filters";

function getCookieValueFromHeader(
  cookieHeader: string | null,
  name: string,
): string | undefined {
  if (!cookieHeader) {
    return undefined;
  }

  const prefix = `${name}=`;

  for (const segment of cookieHeader.split(";")) {
    const trimmedSegment = segment.trim();

    if (trimmedSegment.startsWith(prefix)) {
      return decodeURIComponent(trimmedSegment.slice(prefix.length));
    }
  }

  return undefined;
}

/** POST /api/notifications/read-all
 *
 * "全部标为已读" has to cover both notification families the header badge and
 * the notification center aggregate:
 * - workbench notifications (current task, workflow events, project documents)
 *   are generated from live data, so their read markers live in
 *   WorkbenchNotificationRead;
 * - Loop notifications live on NotificationIntent.readAt.
 *
 * Workbench ids come from the same feed inputs the page renders, so the visible
 * list and the badge both drop to zero. Loop notifications are updated straight
 * in the database because the feed only displays a truncated page of them.
 */
export async function POST(request: Request) {
  const cookieHeader = request.headers.get("cookie");
  const session = await resolveWorkbenchSession({
    getCookieValue: (name) => getCookieValueFromHeader(cookieHeader, name),
  });

  if (!session.loginEmail) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const companyFilters = await getWorkbenchCompanyFilters({
    userId: session.context.userId,
  });
  const selectedFilter = getWorkbenchSelectedSpaceFilter({
    filters: companyFilters,
    cookieValue: getCookieValueFromHeader(cookieHeader, WORKBENCH_SPACE_COOKIE),
  });
  const scope = {
    userId: session.context.userId,
    ...(selectedFilter.companyId ? { companyId: selectedFilter.companyId } : {}),
    ...(selectedFilter.ownerType ? { ownerType: selectedFilter.ownerType } : {}),
  };

  const [overview, documents, loopNotifications] = await Promise.all([
    getWorkbenchOverview({
      teamId: session.context.teamId,
      ...scope,
    }),
    listAccessibleProjectDocuments(scope),
    listAccessibleLoopNotificationIntents(scope),
  ]);
  // Mark exactly the notifications the page renders. `collectWorkbenchNotificationIds`
  // covers every accessible document (hundreds), while the feed only shows the
  // five most recent, so the ids are intersected with the rendered feed.
  const visibleIds = new Set(buildWorkbenchNotificationFeed({
    currentTask: overview.currentTask,
    timelineEvents: overview.timeline.events,
    documents,
    loopNotifications,
  }).items.map((item) => item.id));
  const [markedWorkbench, markedLoops] = await Promise.all([
    markWorkbenchNotificationsRead({
      userId: session.context.userId,
      notificationIds: collectWorkbenchNotificationIds({
        currentTask: overview.currentTask,
        timelineEvents: overview.timeline.events,
        documents,
      }).filter((notificationId) => visibleIds.has(notificationId)),
    }),
    markAccessibleLoopNotificationIntentsRead(scope),
  ]);

  return NextResponse.json({
    ok: true,
    result: { markedWorkbench, markedLoops },
  });
}
