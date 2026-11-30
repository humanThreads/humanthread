"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";


export type WorkerImageCatalogSource = {
  id: string;
  name: string;
  repository: string;
  status?: string;
  versions: Array<{ id: string; tag: string; digest: string; status: string }>;
};

type CatalogAction = (input:
  | { kind: "source"; name: string; repository: string }
  | { kind: "version"; sourceId: string; tag: string; digest: string }
  | { kind: "version-status"; versionId: string; status: "active" | "disabled" }
) => Promise<{ ok: boolean; formError?: string }>;

export function WorkerImageCatalogForm({
  sources,
  action,
}: {
  sources: WorkerImageCatalogSource[];
  action: CatalogAction;
}) {
  const router = useRouter();
  const [sourceId, setSourceId] = useState("");
  const [name, setName] = useState("");
  const [repository, setRepository] = useState("");
  const [tag, setTag] = useState("");
  const [digest, setDigest] = useState("");
  const [managementSourceId, setManagementSourceId] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [versionStatuses, setVersionStatuses] = useState<Record<string, "active" | "disabled">>({});
  const [pending, startTransition] = useTransition();
  const managedSources = managementSourceId ? sources.filter((source) => source.id === managementSourceId) : sources;
  const versionRows = managedSources.flatMap((source) => source.versions.map((version) => ({ source, version })));

  function submitSource() {
    startTransition(async () => {
      const result = await action({ kind: "source", name, repository });
      setMessage(result.ok ? "镜像来源已新增，可以继续新增版本。" : result.formError ?? "新增镜像来源失败。" );
      if (result.ok) {
        setName("");
        setRepository("");
        router.refresh();
      }
    });
  }

  function submitVersion() {
    startTransition(async () => {
      const result = await action({ kind: "version", sourceId, tag, digest });
      setMessage(result.ok ? "镜像版本已新增，可由公司执行网关选择使用。" : result.formError ?? "新增镜像版本失败。" );
      if (result.ok) {
        setTag("");
        setDigest("");
        router.refresh();
      }
    });
  }

  function toggleVersion(versionId: string, currentStatus: "active" | "disabled") {
    const nextStatus = currentStatus === "active" ? "disabled" : "active";
    startTransition(async () => {
      const result = await action({ kind: "version-status", versionId, status: nextStatus });
      setMessage(result.ok
        ? nextStatus === "disabled" ? "镜像版本已禁用" : "镜像版本已启用"
        : result.formError ?? "镜像版本状态更新失败。");
      if (result.ok) setVersionStatuses((current) => ({ ...current, [versionId]: nextStatus }));
    });
  }

  return <div className="dashboard-settings-form">
    <label className="dashboard-field"><span>来源名称</span><input aria-label="来源名称" value={name} onChange={(event) => setName(event.currentTarget.value)} /></label>
    <label className="dashboard-field"><span>镜像仓库</span><input aria-label="镜像仓库" value={repository} onChange={(event) => setRepository(event.currentTarget.value)} maxLength={767} placeholder="registry.example.com/library/worker" /></label>
    <div className="dashboard-decision-actions"><button type="button" className="dashboard-secondary-button" disabled={pending || !name.trim() || !repository.trim()} onClick={submitSource}>新增镜像来源</button></div>
    <label className="dashboard-field"><span>镜像来源</span><select aria-label="镜像来源" value={sourceId} onChange={(event) => setSourceId(event.currentTarget.value)}><option value="">选择镜像来源</option>{sources.map((source) => <option key={source.id} value={source.id}>{source.name} · {source.repository}</option>)}</select></label>
    <label className="dashboard-field"><span>镜像 Tag</span><input aria-label="镜像 Tag" value={tag} onChange={(event) => setTag(event.currentTarget.value)} placeholder="20260917-build" /></label>
    <label className="dashboard-field"><span>镜像 Digest</span><input aria-label="镜像 Digest" value={digest} onChange={(event) => setDigest(event.currentTarget.value)} placeholder="sha256:..." /></label>
    <div className="dashboard-decision-actions">
      <button type="button" className="dashboard-secondary-button" disabled={pending || !sourceId || !tag.trim() || !digest.trim()} onClick={submitVersion}>新增镜像版本</button>
      {message ? <span role="status" className="dashboard-footnote">{message}</span> : null}
    </div>
    <label className="dashboard-field dashboard-field--wide"><span>筛选镜像来源</span><select aria-label="筛选镜像来源" value={managementSourceId} onChange={(event) => setManagementSourceId(event.currentTarget.value)}><option value="">全部来源</option>{sources.map((source) => <option key={source.id} value={source.id}>{source.name} · {source.repository}</option>)}</select></label>
    <div className="dashboard-settings-table" role="table" aria-label="镜像版本列表">
      <div className="dashboard-settings-table__head" role="row"><span role="columnheader">来源</span><span role="columnheader">Tag</span><span role="columnheader">Digest</span><span role="columnheader">状态</span><span role="columnheader"><span className="dashboard-visually-hidden">操作</span></span></div>
      {versionRows.length === 0 ? (
        <div className="dashboard-settings-table__row" role="row"><span role="cell">当前筛选下暂无镜像版本。</span></div>
      ) : versionRows.map(({ source, version }) => {
        const status = versionStatuses[version.id] ?? (version.status === "disabled" ? "disabled" : "active");
        return (
          <div key={`${source.id}:${version.id}`} className="dashboard-settings-table__row" role="row">
            <span role="cell"><strong>{source.name}</strong><small>{source.repository}</small></span>
            <span role="cell">{version.tag}</span>
            <span role="cell"><code>{version.digest.slice(0, 19)}…</code></span>
            <span role="cell"><span className={`dashboard-status ${status === "active" ? "dashboard-status--positive" : "dashboard-status--neutral"}`}>{status === "active" ? "已启用" : "已禁用"}</span></span>
            <span role="cell"><button type="button" className="dashboard-secondary-button" disabled={pending} onClick={() => toggleVersion(version.id, status)}>{status === "active" ? "禁用" : "启用"}</button></span>
          </div>
        );
      })}
    </div>
    <p className="dashboard-footnote">公司执行网关只能使用已启用的镜像版本；部署命令始终使用 Digest，不会使用可变 Tag。</p>
  </div>;
}
