"use client";

import { useEffect, useState } from "react";

/** Only coalesces events during this mounted consumer's current request.
 * No module cache: every later request reaches the authenticated route again. */
export function useWorkbenchNotificationCount(initialUnreadCount: number) {
  const [count, setCount] = useState(initialUnreadCount);
  const [serverCount, setServerCount] = useState(initialUnreadCount);
  if (serverCount !== initialUnreadCount) {
    setServerCount(initialUnreadCount);
    setCount(initialUnreadCount);
  }

  useEffect(() => {
    let active = true;
    let pending = false;
    const controller = new AbortController();
    async function refresh() {
      if (!active || pending) return;
      pending = true;
      try {
        const response = await fetch("/api/notifications/summary", {
          credentials: "same-origin",
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) return;
        const payload = (await response.json()) as {
          ok?: boolean;
          summary?: { unreadCount?: number };
        };
        const next = payload.summary?.unreadCount;
        if (active && payload.ok && typeof next === "number" && Number.isFinite(next) && next >= 0) {
          setCount(next);
        }
      } catch {
        // Keep the last count; a subsequent focus/visibility event can retry.
      } finally {
        pending = false;
      }
    }
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    void refresh();
    document.addEventListener("visibilitychange", refreshWhenVisible);
    window.addEventListener("focus", refreshWhenVisible);
    return () => {
      active = false;
      controller.abort();
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      window.removeEventListener("focus", refreshWhenVisible);
    };
  }, [initialUnreadCount]);

  return count;
}
