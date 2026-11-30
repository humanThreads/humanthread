"use client";

import { Plus, Power } from "lucide-react";
import { useState } from "react";
import type { AgentProvider } from "@humanthread/shared";

export type AgentProfileManagerItem = {
  id: string;
  spaceId: string;
  name: string;
  provider: AgentProvider;
  status: "active" | "disabled";
  model: string | null;
};

export function AgentProfileManager({ initialProfiles, canManage, spaceId }: {
  initialProfiles: AgentProfileManagerItem[];
  canManage: boolean;
  spaceId: string | null;
}) {
  const [profiles, setProfiles] = useState(initialProfiles);
  const [creating, setCreating] = useState(false);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [provider, setProvider] = useState<AgentProvider>("codex");
  const [model, setModel] = useState("");
  const [error, setError] = useState<string | null>(null);
  const manageable = canManage && Boolean(spaceId);

  async function createProfile() {
    if (!spaceId || !name.trim()) return;
    setPendingId("create");
    setError(null);
    try {
      const created = await requestJson("/api/agent-profiles", "POST", {
        commandId: commandId(),
        spaceId,
        name: name.trim(),
        provider,
        ...(model.trim() ? { model: model.trim() } : {}),
      });
      setProfiles((current) => [...current, created].sort((left, right) => left.name.localeCompare(right.name)));
      setName("");
      setModel("");
      setCreating(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Agent Profile 创建失败");
    } finally {
      setPendingId(null);
    }
  }

  async function setStatus(profile: AgentProfileManagerItem) {
    setPendingId(profile.id);
    setError(null);
    const status = profile.status === "active" ? "disabled" : "active";
    try {
      const updated = await requestJson(`/api/agent-profiles/${encodeURIComponent(profile.id)}`, "PATCH", {
        commandId: commandId(),
        status,
      });
      setProfiles((current) => current.map((item) => item.id === updated.id ? updated : item));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Agent Profile 状态更新失败");
    } finally {
      setPendingId(null);
    }
  }

  return <section className="dashboard-view-panel" aria-label="执行配置">
    <header>
      <div>
        <h2>Profiles</h2>
        <small>执行配置 · Profile 与执行端</small>
      </div>
      <div className="dashboard-decision-actions">
        <span className={profiles.some((profile) => profile.status === "active") ? "dashboard-status dashboard-status--positive" : "dashboard-status dashboard-status--neutral"}>
          {profiles.filter((profile) => profile.status === "active").length} 个启用
        </span>
        {manageable ? <button className="dashboard-secondary-button" type="button" onClick={() => { setCreating((current) => !current); setError(null); }}><Plus aria-hidden="true" />新建 Profile</button> : null}
      </div>
    </header>
    {creating && manageable ? <form className="dashboard-inline-form" onSubmit={(event) => { event.preventDefault(); void createProfile(); }}>
      <label className="dashboard-field"><span>Profile 名称</span><input aria-label="Profile 名称" value={name} onChange={(event) => setName(event.currentTarget.value)} /></label>
      <label className="dashboard-field"><span>Provider</span><select aria-label="Provider" value={provider} onChange={(event) => setProvider(event.currentTarget.value === "claude" ? "claude" : event.currentTarget.value === "deepseek" ? "deepseek" : "codex")}><option value="codex">Codex</option><option value="deepseek">DeepSeek</option><option value="claude">Claude</option></select></label>
      <label className="dashboard-field"><span>模型（可选）</span><input aria-label="模型（可选）" value={model} onChange={(event) => setModel(event.currentTarget.value)} /></label>
      <div className="dashboard-decision-actions">
        <button className="dashboard-primary-button" type="submit" disabled={pendingId === "create" || !name.trim()}>创建 Profile</button>
        <button className="dashboard-secondary-button" type="button" onClick={() => setCreating(false)}>取消</button>
      </div>
    </form> : null}
    {error ? <p role="alert" className="dashboard-toast">{error}</p> : null}
    {profiles.length === 0 ? <p className="dashboard-task-empty">当前 Space 没有 Agent Profile。</p> : (
      <div className="dashboard-card-list">
        {profiles.map((profile, index) => (
          <article key={profile.id}>
            {/* The reviewed list alternates the avatar tint starting from the
                plain signal tone. */}
            <span className={`dashboard-avatar${index % 3 === 1 ? " dashboard-avatar--blue" : index % 3 === 2 ? " dashboard-avatar--amber" : ""}`}>
              {profile.name.slice(0, 1).toUpperCase()}
            </span>
            <span>
              <strong>{profile.name}</strong>
              <small>{profile.provider === "deepseek" ? "DeepSeek" : profile.provider === "claude" ? "Claude" : "OpenAI"}{profile.model ? ` · ${profile.model}` : ""}</small>
            </span>
            <span className="dashboard-profile-actions">
              <span className={profile.status === "active" ? "dashboard-status dashboard-status--positive" : "dashboard-status dashboard-status--neutral"}>
                {profile.status === "active" ? "启用" : "停用"}
              </span>
              {/* Machine-readable status stays in the DOM for tooling and tests. */}
              <span className="sr-only" aria-hidden="true">{profile.status}</span>
              {manageable && profile.spaceId === spaceId ? (
                <button className="dashboard-icon-button" type="button" disabled={pendingId === profile.id} aria-label={profile.status === "active" ? `停用 ${profile.name}` : `启用 ${profile.name}`} title={profile.status === "active" ? "停用" : "启用"} onClick={() => void setStatus(profile)}>
                  <Power aria-hidden="true" />
                </button>
              ) : null}
            </span>
          </article>
        ))}
      </div>
    )}
  </section>;
}

async function requestJson(url: string, method: "POST" | "PATCH", body: Record<string, unknown>): Promise<AgentProfileManagerItem> {
  const response = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null) as { ok?: boolean; result?: AgentProfileManagerItem; error?: string } | null;
  if (!response.ok || !payload?.ok || !payload.result) {
    throw Object.assign(new Error(payload?.error ?? "Agent Profile 请求失败"), { status: response.status });
  }
  return payload.result;
}

function commandId(): string {
  return typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `agent-profile-${Date.now().toString(36)}`;
}
