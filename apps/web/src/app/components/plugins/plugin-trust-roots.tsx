"use client";

import { useState } from "react";
import { BadgeCheck, Plus, ShieldCheck } from "lucide-react";

export interface PluginTrustRootView {
  id: string;
  publisherId: string;
  fingerprint: string;
  notBefore: string;
  expiresAt: string;
  revokedAt: string | null;
  status: string;
}

/** 公钥必须是 ed25519 OKP JWK，否则平台侧校验一定失败。 */
function parsePublicKeyJwk(raw: string): { ok: true; value: { kty: "OKP"; crv: "Ed25519"; x: string } } | { ok: false; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "公钥 JWK 必须是合法 JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "公钥 JWK 必须是 JSON 对象" };
  }
  const candidate = parsed as { kty?: unknown; crv?: unknown; x?: unknown };
  if (candidate.kty !== "OKP" || candidate.crv !== "Ed25519" || typeof candidate.x !== "string" || !candidate.x) {
    return { ok: false, reason: "公钥 JWK 必须是 ed25519 的 { kty: \"OKP\", crv: \"Ed25519\", x }" };
  }
  return { ok: true, value: { kty: "OKP", crv: "Ed25519", x: candidate.x } };
}

function dateLabel(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toISOString().slice(0, 10);
}

/**
 * 信任根管理。
 *
 * 第三方发布者的公钥必须登记为信任根，其签名才会被平台接受。
 * 此前只有 API 没有界面，开发者无法自助完成上架。
 */
export function PluginTrustRoots({ companyId, canManage, roots }: {
  companyId: string;
  canManage: boolean;
  roots: readonly PluginTrustRootView[];
}) {
  const [open, setOpen] = useState(false);
  const [publisherId, setPublisherId] = useState("");
  const [jwkText, setJwkText] = useState("");
  const [notBefore, setNotBefore] = useState(() => new Date().toISOString().slice(0, 10));
  const [expiresAt, setExpiresAt] = useState(() => {
    const next = new Date();
    next.setFullYear(next.getFullYear() + 1);
    return next.toISOString().slice(0, 10);
  });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function submit() {
    setError(null);
    setNotice(null);
    if (!publisherId.trim()) {
      setError("请填写发布者 ID");
      return;
    }
    const jwk = parsePublicKeyJwk(jwkText);
    if (!jwk.ok) {
      setError(jwk.reason);
      return;
    }
    setPending(true);
    try {
      const response = await fetch("/api/plugins/trust-roots", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          companyId,
          publisherId: publisherId.trim(),
          publicKeyJwk: jwk.value,
          notBefore: new Date(`${notBefore}T00:00:00.000Z`).toISOString(),
          expiresAt: new Date(`${expiresAt}T00:00:00.000Z`).toISOString(),
        }),
      });
      const payload = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || payload.ok !== true) throw new Error(payload.error ?? "登记信任根失败");
      setNotice("信任根已登记");
      setOpen(false);
      setPublisherId("");
      setJwkText("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "登记信任根失败");
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="plugin-trust-roots" aria-label="信任根管理">
      <header className="plugin-trust-roots__head">
        <div>
          <h3><ShieldCheck size={15} aria-hidden="true" />信任根</h3>
          <p>第三方发布者的公钥登记后才能校验其插件签名。</p>
        </div>
        {canManage ? (
          <button type="button" className="dashboard-filter-button" onClick={() => setOpen((value) => !value)}>
            <Plus size={14} aria-hidden="true" />登记信任根
          </button>
        ) : null}
      </header>

      {error ? <div role="alert" className="dashboard-alert dashboard-alert--danger">{error}</div> : null}
      {notice ? <div role="status" className="dashboard-alert">{notice}</div> : null}

      {open ? (
        <div className="plugin-trust-roots__form">
          <label>发布者 ID<input aria-label="发布者 ID" value={publisherId} onChange={(event) => setPublisherId(event.target.value)} placeholder="acme" /></label>
          <label>公钥 JWK<textarea aria-label="公钥 JWK" value={jwkText} onChange={(event) => setJwkText(event.target.value)} rows={4}
            placeholder='{"kty":"OKP","crv":"Ed25519","x":"..."}' /></label>
          <div className="plugin-trust-roots__dates">
            <label>生效日期<input aria-label="生效日期" type="date" value={notBefore} onChange={(event) => setNotBefore(event.target.value)} /></label>
            <label>失效日期<input aria-label="失效日期" type="date" value={expiresAt} onChange={(event) => setExpiresAt(event.target.value)} /></label>
          </div>
          <div className="plugin-trust-roots__actions">
            <button type="button" className="dashboard-primary-button" disabled={pending} onClick={() => void submit()}>
              {pending ? "提交中…" : "提交登记"}
            </button>
            <button type="button" className="dashboard-filter-button" disabled={pending} onClick={() => setOpen(false)}>取消</button>
          </div>
          <p className="plugin-trust-roots__hint">公钥由 <code>ht-plugin keygen --public-out</code> 生成，指纹即该命令输出的 fingerprint。</p>
        </div>
      ) : null}

      {roots.length === 0 ? (
        <p className="plugin-trust-roots__empty">还没有信任根。第三方插件签名前需先在这里登记发布者公钥。</p>
      ) : (
        <ul className="plugin-trust-roots__list">
          {roots.map((root) => (
            <li key={root.id}>
              <BadgeCheck size={14} aria-hidden="true" />
              <span className="plugin-trust-roots__publisher">{root.publisherId}</span>
              <code title={root.fingerprint}>{root.fingerprint.slice(0, 12)}…</code>
              <span className="plugin-trust-roots__window">{dateLabel(root.notBefore)} → {dateLabel(root.expiresAt)}</span>
              <em data-status={root.revokedAt ? "revoked" : root.status}>{root.revokedAt ? "已撤销" : root.status === "active" ? "生效中" : root.status}</em>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
