"use client";

import { useState } from "react";
import { FolderPlus } from "lucide-react";

export function TeamProjectGrant({ spaceId, teamId, projects }: {
  spaceId: string; teamId: string; projects: ReadonlyArray<{ id: string; name: string }>;
}) {
  const [projectId, setProjectId] = useState(projects[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function grant() {
    if (!projectId || busy) return;
    setBusy(true); setMessage("");
    try {
      const response = await fetch(`/api/spaces/${encodeURIComponent(spaceId)}/smart-teams`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "grant", teamId, projectId }),
      });
      const body = await response.json().catch(() => null) as { ok?: boolean; error?: string } | null;
      if (!response.ok || !body?.ok) throw new Error(body?.error || "关联项目失败");
      setMessage("已关联项目"); window.location.reload();
    } catch (error) { setMessage(error instanceof Error ? error.message : "关联项目失败"); setBusy(false); }
  }
  if (!projects.length) return <span className="dashboard-footnote">当前空间没有可关联项目。</span>;
  return <span className="inline-flex items-center gap-2">
    <select value={projectId} onChange={(event) => setProjectId(event.currentTarget.value)} className="dashboard-field" aria-label="选择要关联的项目">
      {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
    </select>
    <button type="button" className="dashboard-filter-button" disabled={busy || !projectId} onClick={() => void grant()}>
      <FolderPlus aria-hidden="true" className="size-4" />{busy ? "关联中…" : "关联项目"}
    </button>
    {message ? <small className="dashboard-footnote" role="status">{message}</small> : null}
  </span>;
}
