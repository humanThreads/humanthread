"use client";

import { useEffect, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { DangerConfirmDialog } from "../settings-dialog";

type WorkerPool = {
  id: string;
  displayName: string;
  status: "active" | "revoked";
  maxConcurrentRuns: number;
  configuration: Record<string, unknown>;
  health?: "idle" | "running" | "degraded" | "offline" | "revoked";
  capacity?: number;
  currentRuns?: number;
  lastSeenAt?: string | null;
  runtime?: "docker" | "kubernetes";
  taskGroupName?: string | null;
  aliveInstanceCount?: number;
  instances?: WorkerPoolInstance[];
};

type WorkerPoolInstance = {
  instanceId: string;
  health: NonNullable<WorkerPool["health"]>;
  requestedConcurrency: number;
  currentRuns: number;
  lastSeenAt: string | null;
};

async function request(path: string, options?: RequestInit): Promise<unknown> {
  const response = await fetch(path, options);
  const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok) throw new Error(typeof payload?.message === "string" ? payload.message : "Worker Pool 请求失败");
  return payload;
}

const HEALTH_LABELS: Record<NonNullable<WorkerPool["health"]>, string> = {
  idle: "空闲",
  running: "运行中",
  degraded: "异常",
  offline: "离线",
  revoked: "已撤销",
};

function displayLastSeen(value: string | null | undefined): string {
  if (!value) return "未在线";
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return "未在线";
  return parsed.toISOString().replace("T", " ").replace(".000Z", "");
}

export function WorkerPoolSettings({ companyId }: { companyId?: string; projectId?: string }) {
  const companyQuery = companyId ? `?companyId=${encodeURIComponent(companyId)}` : "";
  const companyPayload = companyId ? { companyId } : {};
  const [pools, setPools] = useState<WorkerPool[]>([]);
  const [name, setName] = useState("");
  const [concurrency, setConcurrency] = useState(1);
  const [issuedToken, setIssuedToken] = useState<string | null>(null);
  const [revealPoolId, setRevealPoolId] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    void request(`/api/worker-pools${companyQuery}`).then((poolPayload) => {
      const pools = poolPayload && typeof poolPayload === "object" && Array.isArray(Reflect.get(poolPayload, "pools"))
        ? Reflect.get(poolPayload, "pools") as WorkerPool[] : [];
      setPools(pools);
    }).catch((error) => setNotice(error instanceof Error ? error.message : "无法加载 Linux Worker 配置"));
  }, [companyQuery]);

  async function createPool() {
    if (!name.trim()) return;
    setPending(true); setNotice(null);
    try {
      const payload = await request("/api/worker-pools", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: name.trim(), maxConcurrentRuns: concurrency, configuration: {}, ...companyPayload }),
      }) as { pool?: WorkerPool; bootstrapToken?: string };
      if (payload.pool) setPools((current) => [...current, payload.pool!]);
      setIssuedToken(typeof payload.bootstrapToken === "string" ? payload.bootstrapToken : null);
      setName("");
    } catch (error) { setNotice(error instanceof Error ? error.message : "无法创建 Worker Pool"); }
    finally { setPending(false); }
  }

  async function reveal() {
    if (!revealPoolId || !password) return;
    setPending(true); setNotice(null);
    try {
      const payload = await request(`/api/worker-pools/${encodeURIComponent(revealPoolId)}/token`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "reveal", password, ...companyPayload }),
      }) as { bootstrapToken?: string };
      setIssuedToken(typeof payload.bootstrapToken === "string" ? payload.bootstrapToken : null);
      setPassword(""); setRevealPoolId(null);
    } catch (error) { setNotice(error instanceof Error ? error.message : "无法显示 Token"); }
    finally { setPending(false); }
  }

  async function revokePool(pool: WorkerPool) {
    await request(`/api/worker-pools/${encodeURIComponent(pool.id)}${companyId ? `?companyId=${encodeURIComponent(companyId)}` : ""}`, { method: "DELETE" });
    setPools((current) => current.filter((item) => item.id !== pool.id));
  }

  const poolTitle = companyId ? "公司 Worker 资源" : "个人 Worker 资源";
  const poolDescription = companyId
    ? "管理本公司项目可用的 Pool、并发与运行状态。"
    : "管理个人项目可用的 Pool、并发与运行状态。";

  return <>
    <section className="dashboard-settings-section">
      <header>
        <div>
          <h3>{poolTitle}</h3>
          <small>{poolDescription}</small>
        </div>
      </header>
      {notice ? <p role="alert" className="dashboard-footnote">{notice}</p> : null}
      {pools.length > 0 ? (
        <div className="dashboard-settings-list">
          {pools.map((pool) => {
            const revoked = pool.status === "revoked";
            const healthLabel = revoked ? "已撤销" : pool.health ? HEALTH_LABELS[pool.health] : "离线";
            const healthTone = revoked
              ? "dashboard-status--neutral"
              : pool.health === "running"
                ? "dashboard-status--blue"
                : pool.health === "idle"
                  ? "dashboard-status--positive"
                  : pool.health === "degraded"
                    ? "dashboard-status--amber"
                    : "dashboard-status--neutral";
            const runtimeLabel = pool.runtime === "kubernetes" ? "Kubernetes" : pool.runtime === "docker" ? "Docker" : "Worker";
            return (
              <article key={pool.id} className="dashboard-settings-pool" data-setting-pool={pool.id}>
                <header>
                  <div>
                    <strong>{pool.displayName}</strong>
                    <small>{runtimeLabel}{pool.taskGroupName ? ` · ${pool.taskGroupName}` : ""} · 并发上限 {pool.maxConcurrentRuns}</small>
                  </div>
                  <span className={`dashboard-status ${healthTone}`}>{healthLabel}</span>
                </header>
                <div className="dashboard-settings-pool__facts">
                  <span><small>容量</small><strong>{pool.currentRuns ?? 0} / {pool.maxConcurrentRuns}</strong></span>
                  <span><small>存活实例</small><strong>{pool.aliveInstanceCount ?? pool.instances?.length ?? 0}</strong></span>
                  <span><small>最近心跳</small><strong>{displayLastSeen(pool.lastSeenAt)}</strong></span>
                </div>
                {(pool.instances?.length ?? 0) > 0 ? (
                  <ul className="dashboard-settings-instances">
                    {pool.instances?.map((instance) => (
                      <li key={instance.instanceId}>
                        <span>{instance.instanceId}</span>
                        <span>{HEALTH_LABELS[instance.health]}</span>
                        <span>{instance.currentRuns} / {instance.requestedConcurrency}</span>
                        <span>{displayLastSeen(instance.lastSeenAt)}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                <footer>
                  {!revoked ? (
                    <button type="button" className="dashboard-secondary-button" onClick={() => { setRevealPoolId(pool.id); setIssuedToken(null); }}>显示 Token</button>
                  ) : null}
                  <DangerConfirmDialog
                    triggerLabel="删除 Worker Pool"
                    triggerAriaLabel={`删除 Worker Pool ${pool.displayName}`}
                    title="删除 Worker Pool"
                    description={`删除后 ${pool.displayName} 将立即撤销连接，不能再接收新任务。历史 Loop 绑定会保留。`}
                    actionLabel="确认删除 Worker Pool"
                    triggerAppearance="dashboard-secondary-button dashboard-secondary-button--danger"
                    onConfirm={() => revokePool(pool)}
                  />
                </footer>
                {revealPoolId === pool.id ? (
                  <div className="dashboard-settings-form dashboard-settings-form--narrow">
                    <label className="dashboard-field">
                      <span>当前密码</span>
                      <input aria-label="当前密码" type="password" value={password} onChange={(event) => setPassword(event.currentTarget.value)} />
                    </label>
                    <div className="dashboard-decision-actions">
                      <button type="button" className="dashboard-secondary-button" disabled={pending || !password} onClick={() => void reveal()}>确认显示</button>
                    </div>
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      ) : (
        <p className="dashboard-footnote">尚无 Worker Pool。创建后任务需要显式选择才能使用。</p>
      )}
    </section>

    <section className="dashboard-settings-section">
      <header>
        <div>
          <h3>新建 Worker Pool</h3>
          <small>Pool 归当前账号所有，任务需要显式选择才能使用。</small>
        </div>
      </header>
      <div className="dashboard-settings-form">
        <label className="dashboard-field">
          <span>名称</span>
          <input aria-label="Worker Pool 名称" value={name} onChange={(event) => setName(event.currentTarget.value)} />
        </label>
        <label className="dashboard-field">
          <span>并发上限</span>
          <input aria-label="最大并发" type="number" min={1} max={128} value={concurrency} onChange={(event) => setConcurrency(Math.min(128, Math.max(1, Number(event.currentTarget.value) || 1)))} />
        </label>
        <div className="dashboard-decision-actions">
          <button type="button" className="dashboard-primary-button" disabled={pending || !name.trim()} onClick={() => void createPool()}>创建 Pool</button>
        </div>
        {issuedToken ? (
          <div className="dashboard-settings-secret">
            <code>{issuedToken}</code>
            <small>请立即复制到 Worker 启动配置；重新显示需要再次输入当前密码。</small>
          </div>
        ) : null}
      </div>
    </section>

    <section className="dashboard-settings-section">
      <header>
        <div>
          <h3>模型站点</h3>
          <small>模型站点与上游凭据由本地执行网关管理。</small>
        </div>
      </header>
      <p className="dashboard-footnote">平台不接收站点地址、模型清单或 API Key；请在已绑定的本地执行网关中维护。</p>
      {companyId ? <a className="dashboard-secondary-button inline-flex items-center gap-2" href={`/gateways?company=${encodeURIComponent(companyId)}`}>
        <ArrowUpRight aria-hidden="true" size={14} />
        打开执行网关管理模型站点
      </a> : null}
    </section>
  </>;
}
