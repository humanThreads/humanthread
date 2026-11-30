"use client";

import Link from "next/link";
import { BellIcon } from "./workbench-icons";
import { useWorkbenchNotificationCount } from "./use-workbench-notification-count";

export function WorkbenchNotificationLink({
  initialUnreadCount = 0,
}: {
  initialUnreadCount?: number;
}) {
  const unreadCount = useWorkbenchNotificationCount(initialUnreadCount);

  return (
    <Link
      href="/notifications"
      className="relative grid h-7 w-7 place-items-center rounded-full transition hover:bg-[#f2f5fa]"
      aria-label="站内信"
    >
      <BellIcon active={false} />
      {unreadCount > 0 ? (
        <span className="absolute -right-1 -top-1 grid h-3 min-w-3 place-items-center rounded-full border border-white bg-[#cf222e] px-1 text-[8px] font-semibold leading-none text-white">
          {unreadCount}
        </span>
      ) : null}
    </Link>
  );
}
