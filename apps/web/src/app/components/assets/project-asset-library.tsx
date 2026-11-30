"use client";

import { useMemo, useState } from "react";

import {
  ASSET_KINDS,
  ASSET_KIND_LABEL,
  SCAN_LABEL,
  formatBytes,
  isRunnableVersion,
  type AssetKind,
  type AssetLibraryView,
  type ProjectAssetView,
} from "../../../lib/assets/contracts";

export function ProjectAssetLibrary({ view, projectId }: { view: AssetLibraryView; projectId?: string }) {
  const [kind, setKind] = useState<AssetKind | "all">("all");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<ProjectAssetView | null>(null);

  const filtered = useMemo(() => view.assets.filter((asset) => {
    const matchesKind = kind === "all" || asset.kind === kind;
    const text = `${asset.name} ${asset.tags.join(" ")}`.toLowerCase();
    return matchesKind && (!query.trim() || text.includes(query.trim().toLowerCase()));
  }), [view.assets, kind, query]);

  return (
    <div className="space-y-4">
      {view.backend === "pending" ? (
        <div role="status" className="dashboard-alert">
          资产后端尚未接入：本页展示 UI 契约与空态，不会把未扫描或未接通的数据标成可用。
        </div>
      ) : null}

      {projectId ? <form className="dashboard-card flex flex-wrap items-end gap-2 p-3" onSubmit={async (event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/assets/upload`, { method: "POST", body: form });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || !payload.ok) { window.alert(`上传失败：${payload.errorCode ?? response.status}`); return; }
        window.location.reload();
      }}>
        <label className="text-sm">文件<input type="file" name="file" required /></label>
        <label className="text-sm">名称<input className="dashboard-input" name="name" placeholder="留空用文件名" /></label>
        <label className="text-sm">类型<select className="dashboard-input" name="kind" defaultValue="text"><option value="text">文本</option><option value="image">图片</option><option value="video">视频</option><option value="node">节点</option><option value="demo">Demo</option></select></label>
        <label className="text-sm">版本<input className="dashboard-input" name="version" defaultValue="1" required /></label>
        <button type="submit" className="dashboard-primary-button">上传资产</button>
        <p className="text-xs text-[#5d6b83]">上传后为“扫描中”，扫描通过前不可下载或运行。</p>
      </form> : null}
      {view.storage ? <section className="dashboard-card p-4" aria-labelledby="asset-storage-heading">
        <h2 id="asset-storage-heading" className="text-base font-semibold">存储适配器</h2>
        <p className="text-sm text-[#5d6b83]">只展示能力与状态；不展示连接参数或凭证。</p>
        <ul className="mt-2 grid gap-1 text-sm md:grid-cols-2">
          {view.storage.map((adapter) => <li key={adapter.kind}><strong>{adapter.label}</strong> · {adapter.status === "ready" ? "可用" : adapter.status === "pending_verification" ? "待验证" : "未启用"} · {adapter.reason}</li>)}
        </ul>
      </section> : null}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={kind === "all" ? "dashboard-primary-button" : "dashboard-secondary-button"} onClick={() => setKind("all")}>全部</button>
        {ASSET_KINDS.map((candidate) => (
          <button key={candidate} type="button" className={kind === candidate ? "dashboard-primary-button" : "dashboard-secondary-button"} onClick={() => setKind(candidate)}>
            {ASSET_KIND_LABEL[candidate]}
          </button>
        ))}
        <label className="ml-auto text-sm">
          <span className="sr-only">搜索资产</span>
          <input className="dashboard-input" placeholder="搜索名称或标签" value={query} onChange={(event) => setQuery(event.target.value)} />
        </label>
      </div>

      {filtered.length === 0 ? (
        <div className="dashboard-empty">
          <strong>还没有资产</strong>
          <p>上传或导入后会显示固定版本、扫描状态、大小和引用关系。</p>
        </div>
      ) : (
        <ul className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {filtered.map((asset) => {
            const latest = asset.versions[0];
            return (
              <li key={asset.id} className="dashboard-card p-4">
                <button type="button" className="text-left" onClick={() => setSelected(asset)}>
                  <div className="flex items-center justify-between gap-2">
                    <strong>{asset.name}</strong>
                    <span className="dashboard-pill">{ASSET_KIND_LABEL[asset.kind]}</span>
                  </div>
                  <p className="mt-1 text-sm text-[#5d6b83]">
                    {latest ? `v${latest.version} · ${formatBytes(latest.byteSize)} · ${SCAN_LABEL[latest.scanStatus]}` : "无版本"}
                  </p>
                  <p className="text-xs text-[#5d6b83]">{asset.referenceCount} 处引用 · {asset.storageStatus === "offline" ? "存储离线" : "存储在线"}</p>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {selected ? (
        <section className="dashboard-card p-4" aria-label="资产详情">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold">{selected.name}</h2>
            <button type="button" className="dashboard-secondary-button" onClick={() => setSelected(null)}>关闭</button>
          </div>
          <p className="text-sm text-[#5d6b83]">不可变版本：{selected.versions.length} 个；运行只能使用扫描通过的固定版本。</p>
          <ol className="mt-3 space-y-2">
            {selected.versions.map((version) => (
              <li key={version.id} className="border-t border-[#e6e9ef] pt-2 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <strong>v{version.version}</strong>
                  <span>{SCAN_LABEL[version.scanStatus]}</span>
                  <span>{formatBytes(version.byteSize)}</span>
                  <span className="text-[#5d6b83]">{version.mimeType}</span>
                  {isRunnableVersion(version) && selected.storageStatus === "online"
                    ? <a className="dashboard-secondary-button" href={`/api/assets/${version.id}`}>下载</a>
                    : <span className="dashboard-pill dashboard-pill--muted">不可下载</span>}
                </div>
                <code className="block break-all text-xs text-[#5d6b83]">{version.checksum}</code>
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      <section className="dashboard-card p-4" aria-labelledby="demo-heading">
        <h2 id="demo-heading" className="text-base font-semibold">Demo 预览</h2>
        <p className="text-sm text-[#5d6b83]">Demo 只在隔离 preview origin 打开；不注入平台 Cookie 或会话。</p>
        {view.demos.length === 0 ? <p className="mt-2 text-sm text-[#5d6b83]">还没有 Demo 版本。</p> : (
          <ul className="mt-3 space-y-2">
            {view.demos.map((demo) => (
              <li key={demo.id} className="border-t border-[#e6e9ef] pt-2">
                <strong>{demo.name}</strong>
                {demo.versions.map((version) => (
                  <div key={version.id} className="mt-1 flex flex-wrap items-center gap-2 text-sm">
                    <span>v{version.version}</span>
                    <code className="break-all text-xs">{version.entryPath}</code>
                    <span className="text-[#5d6b83]">{version.workerCheck ? workerCheckLabel(version.workerCheck) : "未核对"}</span>
                    {version.previewUrl ? <a className="dashboard-secondary-button" href={version.previewUrl} target="_blank" rel="noreferrer">预览</a> : <span className="dashboard-pill dashboard-pill--muted">预览未接入</span>}
                  </div>
                ))}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function workerCheckLabel(check: NonNullable<import("../../../lib/assets/contracts").DemoVersionView["workerCheck"]>): string {
  if (check.status === "passed") return "Worker 核对通过";
  if (check.status === "mismatch") return `Worker 版本不一致：期望 ${check.expectedVersion}，实际 ${check.actualVersion}`;
  return "Worker 缺少对应版本";
}
