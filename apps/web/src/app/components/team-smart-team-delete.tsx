"use client";

import { useState } from "react";
import { Trash2 } from "lucide-react";

/** Team removal is an explicit, per-team action; runs keep the team undeletable. */
export function TeamSmartTeamDelete({ projectId, spaceId, teamId, teamName, revision }: {
  projectId?: string; spaceId?: string; teamId: string; teamName: string; revision: number;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function remove() {
    if (!window.confirm(`删除团队「${teamName}」？此操作不可恢复。`)) return;
    setBusy(true); setMessage("");
    try {
      const endpoint = spaceId ? `/api/spaces/${encodeURIComponent(spaceId)}/smart-teams` : `/api/projects/${encodeURIComponent(projectId ?? "")}/smart-teams`;
      const response = await fetch(endpoint, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "delete", teamId, expectedRevision: revision }),
      });
      const body = await response.json().catch(() => null) as { ok?: boolean; error?: string } | null;
      if (!response.ok || !body?.ok) throw new Error(body?.error || "删除团队失败");
      window.location.assign("/team");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "删除团队失败");
      setBusy(false);
    }
  }
  return <span className="inline-flex items-center gap-2">
    <button type="button" onClick={() => void remove()} disabled={busy} aria-label={`删除${teamName}`}
      className="dashboard-filter-button dashboard-filter-button--danger"><Trash2 aria-hidden="true" className="size-4" />{busy ? "删除中…" : "删除"}</button>
    {message ? <small className="dashboard-footnote" role="alert">{message}</small> : null}
  </span>;
}
