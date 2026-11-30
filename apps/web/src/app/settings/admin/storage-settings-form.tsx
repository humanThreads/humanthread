"use client";

import { useState } from "react";

type StorageConfig = { provider: "local" | "oss" | "s3"; rootPath?: string; bucket?: string; endpoint?: string; region?: string; credentialRef?: string; scan: "configured" | "unconfigured" };

export function StorageSettingsForm({ initial }: { initial: StorageConfig | null }) {
  const [config, setConfig] = useState<StorageConfig>(initial ?? { provider: "local", rootPath: "apps/web/storage", scan: "unconfigured" });
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  async function save() {
    setPending(true); setMessage(null);
    try {
      const response = await fetch("/api/settings/storage", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ config }) });
      const body = await response.json() as { ok?: boolean; error?: string };
      setMessage(response.ok && body.ok ? "文件存储配置已保存" : body.error ?? "保存失败");
    } catch { setMessage("保存失败"); } finally { setPending(false); }
  }
  return <div className="dashboard-settings-form dashboard-settings-form--narrow">
    <label className="dashboard-field"><span>存储方式</span><select aria-label="文件存储方式" value={config.provider} onChange={(event) => setConfig({ ...config, provider: event.target.value as StorageConfig["provider"] })}><option value="local">服务器本地路径</option><option value="oss">阿里云 OSS</option><option value="s3">兼容 S3</option></select></label>
    {config.provider === "local"
      ? <label className="dashboard-field dashboard-field--wide"><span>本地路径</span><input aria-label="本地存储路径" value={config.rootPath ?? ""} onChange={(event) => setConfig({ ...config, rootPath: event.target.value })} /></label>
      : <>
        <label className="dashboard-field dashboard-field--wide"><span>对象存储端点</span><input aria-label="对象存储端点" value={config.endpoint ?? ""} onChange={(event) => setConfig({ ...config, endpoint: event.target.value })} /></label>
        <label className="dashboard-field"><span>Bucket</span><input aria-label="对象存储 Bucket" value={config.bucket ?? ""} onChange={(event) => setConfig({ ...config, bucket: event.target.value })} /></label>
        {config.provider === "s3" ? <label className="dashboard-field"><span>Region</span><input aria-label="对象存储 Region" value={config.region ?? ""} onChange={(event) => setConfig({ ...config, region: event.target.value })} /></label> : null}
        <label className="dashboard-field dashboard-field--wide"><span>凭据引用</span><input aria-label="凭据引用" value={config.credentialRef ?? ""} onChange={(event) => setConfig({ ...config, credentialRef: event.target.value })} placeholder="secret/oss-humanthread" /></label>
      </>}
    <label className="dashboard-field"><span>病毒扫描</span><select aria-label="病毒扫描状态" value={config.scan} onChange={(event) => setConfig({ ...config, scan: event.target.value as StorageConfig["scan"] })}><option value="unconfigured">未配置（pending_scan）</option><option value="configured">已配置</option></select></label>
    <div className="dashboard-decision-actions"><button type="button" className="dashboard-primary-button" disabled={pending} onClick={() => void save()}>{pending ? "保存中…" : "保存文件存储配置"}</button>{message ? <span role="status" className="dashboard-footnote">{message}</span> : null}</div>
    <p className="dashboard-footnote">任务附件、文档附件和验收证据统一使用此配置；凭据只填写 Secret 引用，不写入业务数据。</p>
  </div>;
}
