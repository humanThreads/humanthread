"use client";

import { Bell } from "lucide-react";
import Link from "next/link";
import { useWorkbenchNotificationCount } from "./use-workbench-notification-count";

export function WorkbenchNotificationButton({ initialUnreadCount = 0 }: { initialUnreadCount?: number }) {
  const unreadCount = useWorkbenchNotificationCount(initialUnreadCount);

  return (
    <Link
      className="dashboard-header-icon dashboard-notification-button"
      href="/notifications"
      aria-label={unreadCount > 0 ? `通知中心，${unreadCount} 条未读` : "通知中心"}
      data-notification-count={unreadCount}
    >
      <Bell aria-hidden="true" />
      {unreadCount > 0 ? (
        <span className="dashboard-notification-badge" aria-hidden="true">
          {unreadCount > 99 ? "99+" : unreadCount}
        </span>
      ) : null}
    </Link>
  );
}
