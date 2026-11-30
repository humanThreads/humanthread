"use client";

import { CheckCheck, LoaderCircle } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";

/** The reviewed sample renders "全部标为已读" as a plain link, so it never
    marked anything read. This performs the mutation, then refreshes so both the
    list and the header badge render the persisted state. */
export function MarkAllNotificationsReadButton({ unreadCount }: { unreadCount: number }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const disabled = pending || unreadCount === 0;

  async function markAllRead() {
    setPending(true);
    setMessage(null);
    try {
      const response = await fetch("/api/notifications/read-all", {
        method: "POST",
        credentials: "same-origin",
        headers: { accept: "application/json" },
      });
      const body = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || !body.ok) throw new Error(body.error ?? "标记失败");
      setMessage("已全部标为已读");
      router.refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "标记失败，请重试");
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="dashboard-filter-button"
        onClick={() => void markAllRead()}
        disabled={disabled}
        aria-disabled={disabled}
        aria-label={unreadCount > 0 ? `全部标为已读，共 ${unreadCount} 条未读` : "全部标为已读，当前没有未读"}
      >
        {pending ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <CheckCheck aria-hidden="true" />}
        {pending ? "标记中…" : "全部标为已读"}
      </button>
      {/* `sr-only` is absolutely positioned, so the live region announces the
          result without adding a flex item or leaking into the button label. */}
      {message ? <span className="sr-only" role="status">{message}</span> : null}
    </>
  );
}
