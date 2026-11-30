"use client";

import { Check, Clipboard, Pencil, RadioTower, RefreshCw, ServerCog, ShieldOff, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";

import { DangerConfirmDialog } from "../settings-dialog";
import { GatewayMigrationPanel } from "./gateway-migration-panel";
import { isPublicGatewayEndpoint, publicGatewayEntry } from "../../../lib/local-gateway/public-endpoint";
import { DEFAULT_KUBERNETES_NAMESPACE } from "../../../lib/local-gateway/install-command";

type GatewayNode = {
  id: string;
  deviceId: string;
  fingerprint: string;
  endpoint: string | null;
  role: "leader" | "standby";
  epoch: number;
  status: "online" | "offline" | "draining" | "revoked";
  lastSeenAt: string | null;
  agentVersion: string | null;
  imageDigest: string | null;
};

type GatewayExposure = {
  proxyEnabled: boolean;
  ingressEnabled: boolean;
  directEnabled: boolean;
  ingressClass: string | null;
  publicHost: string | null;
  tlsSecret: string | null;
  proxyEndpoint: string | null;
  publicEndpoint: string | null;
};

type GatewayGroup = {
  id: string;
  displayName: string;
  exposure?: GatewayExposure;
  status: "degraded" | "blocked_ha" | "ready" | "standby";
  endpointHints: string[];
  configVersion: number;
  createdAt: string;
  updatedAt: string;
  nodes: GatewayNode[];
};

type ReleaseConfig = {
  imageReference: string;
  imageDigest: string;
  workerImageReference: string;
  workerImageDigest: string;
  kubernetesImagePullSecret: string;
  kubernetesStorageClass?: string;
  kubernetesStorageSize: string;
  kubernetesWorkerDataClaim: string;
  kubernetesIngressClass?: string;
  kubernetesIngressDomain?: string;
};

type GatewayDeploymentMethod = "linux" | "kubernetes";

type IssuedBinding = {
  group: GatewayGroup;
  binding: { id: string; roleHint: "leader" | "standby"; expiresAt: string };
  bindingToken: string;
  installCommand: string;
  deploymentMethod?: GatewayDeploymentMethod;
};

export function GatewaySettings({ companyId, pollIntervalMs = 30_000 }: {
  companyId: string;
  pollIntervalMs?: number;
}) {
  const [groups, setGroups] = useState<GatewayGroup[]>([]);
  const [release, setRelease] = useState<ReleaseConfig | null>(null);
  const [displayName, setDisplayName] = useState("");
  const [roleHint, setRoleHint] = useState<"leader" | "standby">("leader");
  const [deploymentMethod, setDeploymentMethod] = useState<GatewayDeploymentMethod>("linux");
  const [kubernetesNamespace, setKubernetesNamespace] = useState(DEFAULT_KUBERNETES_NAMESPACE);
  const [proxyEnabled, setProxyEnabled] = useState(true);
  const [ingressEnabled, setIngressEnabled] = useState(false);
  const [directEnabled, setDirectEnabled] = useState(false);
  const [ingressClass, setIngressClass] = useState("");
  const [publicHost, setPublicHost] = useState("");
  const [tlsSecret, setTlsSecret] = useState("");
  const [issued, setIssued] = useState<IssuedBinding | null>(null);
  const [commandCopied, setCommandCopied] = useState(false);
  const [tokenCopied, setTokenCopied] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [releaseUnavailable, setReleaseUnavailable] = useState(false);
  const [pending, setPending] = useState(false);
  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [reissueRoles, setReissueRoles] = useState<Record<string, "leader" | "standby">>({});
  const [reissueMethods, setReissueMethods] = useState<Record<string, GatewayDeploymentMethod>>({});
  const [reissueNamespaces, setReissueNamespaces] = useState<Record<string, string>>({});

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      request("/api/settings/local-gateway"),
      request(gatewayGroupsPath(companyId)),
    ]).then(([releaseResult, groupResult]) => {
      if (cancelled) return;
      if (releaseResult.ok) {
        setRelease(parseRelease(releaseResult.payload));
        setReleaseUnavailable(false);
      } else {
        setRelease(null);
        setReleaseUnavailable(releaseResult.status === 503);
        setNotice(releaseResult.message);
      }
      if (groupResult.ok) setGroups(parseGroups(groupResult.payload));
      else setNotice(groupResult.message);
    }).catch((error) => {
      if (!cancelled) setNotice(error instanceof Error ? error.message : "无法读取本地网关状态");
    });
    return () => { cancelled = true; };
  }, [companyId]);

  useEffect(() => {
    if (!issued) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const result = await request(gatewayGroupsPath(companyId));
        if (cancelled) return;
        if (result.ok) setGroups(parseGroups(result.payload));
        else setNotice("网关状态暂时无法刷新，将在稍后重试");
      } catch {
        if (!cancelled) setNotice("网关状态暂时无法刷新，将在稍后重试");
      }
    };
    const timer = window.setInterval(() => void poll(), pollIntervalMs);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [companyId, issued, pollIntervalMs]);

  async function issueInstallCommand() {
    if (!displayName.trim()) return;
    setPending(true);
    setNotice(null);
    setCommandCopied(false);
    setTokenCopied(false);
    try {
      const result = await request(gatewayGroupsPath(companyId), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          displayName: displayName.trim(),
          roleHint,
          deploymentMethod,
          ...(deploymentMethod === "kubernetes" ? {
            kubernetesNamespace: kubernetesNamespace.trim(),
            exposure: {
              proxyEnabled,
              ingressEnabled,
              directEnabled,
              ...(ingressEnabled ? { ingressClass: ingressClass.trim(), publicHost: publicHost.trim() } : {}),
              ...(ingressEnabled && tlsSecret.trim() ? { tlsSecret: tlsSecret.trim() } : {}),
            },
          } : {}),
        }),
      });
      if (!result.ok) {
        if (result.status === 503) {
          setRelease(null);
          setReleaseUnavailable(true);
        }
        throw new Error(result.message);
      }
      const next = parseIssuedBinding(result.payload);
      setIssued(next);
      setGroups((current) => upsertGroup(current, next.group));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "无法创建网关安装命令");
    } finally {
      setPending(false);
    }
  }

  async function copyCommand(command: string) {
    try {
      await navigator.clipboard.writeText(command);
      setCommandCopied(true);
    } catch {
      setNotice("浏览器未授予剪贴板权限，请选中命令手动复制");
    }
  }

  async function copyBindingToken(token: string) {
    try {
      await navigator.clipboard.writeText(token);
      setTokenCopied(true);
    } catch {
      setNotice("浏览器未授予剪贴板权限，请选中绑定码手动复制");
    }
  }

  async function renameGroup(group: GatewayGroup) {
    const nextName = renameValue.trim();
    if (!nextName) return;
    setPending(true);
    setNotice(null);
    try {
      const result = await request(gatewayGroupsPath(companyId), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "rename", id: group.id, displayName: nextName }),
      });
      if (!result.ok) throw new Error(result.message);
      const next = parseGroup(result.payload);
      setGroups((current) => replaceGroup(current, next));
      setRenamingGroupId(null);
      setRenameValue("");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "无法修改网关组名称");
    } finally {
      setPending(false);
    }
  }

  async function reissueCommand(group: GatewayGroup) {
    setPending(true);
    setNotice(null);
    setCommandCopied(false);
    setTokenCopied(false);
    try {
      const result = await request(gatewayGroupsPath(companyId), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "reissue",
          id: group.id,
          roleHint: reissueRoles[group.id] ?? "leader",
          deploymentMethod: reissueMethods[group.id] ?? "linux",
          ...(reissueMethods[group.id] === "kubernetes"
            ? { kubernetesNamespace: (reissueNamespaces[group.id] ?? DEFAULT_KUBERNETES_NAMESPACE).trim() }
            : {}),
        }),
      });
      if (!result.ok) {
        if (result.status === 503) {
          setRelease(null);
          setReleaseUnavailable(true);
        }
        throw new Error(result.message);
      }
      const next = parseIssuedBinding(result.payload);
      setIssued(next);
      setGroups((current) => upsertGroup(current, next.group));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "无法生成新的安装命令");
    } finally {
      setPending(false);
    }
  }

  async function revokeNode(group: GatewayGroup, node: GatewayNode) {
    setPending(true);
    setNotice(null);
    try {
      const result = await request(gatewayGroupsPath(companyId), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "revoke_node", id: group.id, nodeId: node.id }),
      });
      if (!result.ok) throw new Error(result.message);
      setGroups((current) => current.map((candidate) => candidate.id === group.id ? {
        ...candidate,
        nodes: candidate.nodes.map((currentNode) => currentNode.id === node.id ? {
          ...currentNode,
          status: "revoked" as const,
        } : currentNode),
      } : candidate));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "无法撤销网关节点");
    } finally {
      setPending(false);
    }
  }

  async function removeGroup(group: GatewayGroup) {
    const result = await request(gatewayGroupsPath(companyId), {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: group.id, confirmName: group.displayName }),
    });
    if (!result.ok) {
      setNotice(result.message);
      throw new Error(result.message);
    }
    const disposition = object(result.payload).disposition;
    if (disposition !== "archived" && disposition !== "purged") {
      throw new Error("平台未返回有效的网关删除结果");
    }
    setGroups((current) => current.filter((candidate) => candidate.id !== group.id));
    if (issued?.group.id === group.id) setIssued(null);
    setNotice(disposition === "archived"
      ? "网关已归档；历史任务和用量仍可在审计记录中追溯。"
      : "测试网关已删除。");
  }

  const installCommand = issued?.installCommand ?? "";
  const issuedDeploymentMethod = issued?.deploymentMethod
    ?? (issued?.installCommand.includes("/api/local-gateway/install/kubernetes") ? "kubernetes" : "linux");

  return <>
    <section className="dashboard-settings-section" data-gateway-create="">
      <header>
        <div>
          <h3>创建执行网关</h3>
          <small>选择公司的 Linux 主机或 Kubernetes 集群执行一条命令；网关注册后长期保存自己的设备身份。</small>
        </div>
      </header>
      {notice ? <p role="alert" className="dashboard-footnote">{notice}</p> : null}
      <div className="dashboard-settings-form dashboard-settings-form--narrow gateway-create-form">
        <label className="dashboard-field">
          <span>网关组名称</span>
          <input
            aria-label="网关组名称"
            value={displayName}
            onChange={(event) => setDisplayName(event.currentTarget.value)}
            placeholder="例如：上海办公室主网关"
            maxLength={191}
          />
        </label>
        <label className="dashboard-field">
          <span>部署方式</span>
          <select
            aria-label="部署方式"
            value={deploymentMethod}
            onChange={(event) => setDeploymentMethod(event.currentTarget.value as GatewayDeploymentMethod)}
          >
            <option value="linux">Linux 主机</option>
            <option value="kubernetes">Kubernetes 集群</option>
          </select>
        </label>
        {deploymentMethod === "kubernetes" ? (
          <label className="dashboard-field">
            <span>Kubernetes namespace</span>
            <input
              aria-label="Kubernetes namespace"
              value={kubernetesNamespace}
              onChange={(event) => setKubernetesNamespace(event.currentTarget.value)}
              pattern="[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
              maxLength={63}
              spellCheck={false}
              required
            />
          </label>
        ) : null}
        {deploymentMethod === "kubernetes" ? (
          <fieldset className="dashboard-field">
            <legend>入口方式（可多选）</legend>
            <label className="dashboard-check"><input type="checkbox" aria-label="平台反向代理" checked={proxyEnabled} onChange={(event) => setProxyEnabled(event.currentTarget.checked)} /> 平台反向代理（推荐）</label>
            <label className="dashboard-check"><input type="checkbox" aria-label="使用自己的 Ingress" checked={ingressEnabled} onChange={(event) => setIngressEnabled(event.currentTarget.checked)} /> 使用自己的 Ingress</label>
            {ingressEnabled ? <>
              <label className="dashboard-field"><span>IngressClass</span><input aria-label="IngressClass" value={ingressClass} onChange={(event) => setIngressClass(event.currentTarget.value)} required /></label>
              <label className="dashboard-field"><span>自己的域名</span><input aria-label="Ingress 域名" value={publicHost} onChange={(event) => setPublicHost(event.currentTarget.value)} placeholder="gateway.example.com" required /></label>
              <label className="dashboard-field"><span>TLS Secret（可选）</span><input aria-label="TLS Secret" value={tlsSecret} onChange={(event) => setTlsSecret(event.currentTarget.value)} /></label>
            </> : null}
            <label className="dashboard-check"><input type="checkbox" aria-label="允许局域网直连" checked={directEnabled} onChange={(event) => setDirectEnabled(event.currentTarget.checked)} /> 高级：允许局域网直连（有暴露风险）</label>
            {directEnabled ? <p className="text-sm text-[#b42318]">直连会生成 NodePort/LoadBalancer，请确认已有网络隔离和访问控制。</p> : null}
            {!proxyEnabled && !ingressEnabled && !directEnabled ? <p className="text-sm text-[#b42318]">至少选择一种入口方式。</p> : null}
          </fieldset>
        ) : null}
        <label className="dashboard-field">
          <span>首个节点角色</span>
          <select
            aria-label="首个节点角色"
            value={roleHint}
            onChange={(event) => setRoleHint(event.currentTarget.value as "leader" | "standby")}
          >
            <option value="leader">主节点</option>
            <option value="standby">备用节点</option>
          </select>
        </label>
        <div className="dashboard-decision-actions">
          <button
            type="button"
            className="dashboard-primary-button"
            disabled={pending || !displayName.trim()}
            onClick={() => void issueInstallCommand()}
          >
            {pending ? "生成中" : "创建安装命令"}
          </button>
          <span
            className="dashboard-footnote"
            data-gateway-release-state={release ? "published" : releaseUnavailable ? "unpublished" : "unknown"}
            data-state={release ? "published" : releaseUnavailable ? "unpublished" : "unknown"}
          >
            {release ? `固定镜像 ${shortDigest(release.imageDigest)}` : releaseUnavailable ? "镜像未发布" : "等待镜像状态"}
          </span>
        </div>
      </div>

      {issued ? (
        <div className="dashboard-settings-callout gateway-install-command" data-gateway-install-command="">
          <div>
            <strong>
              <RadioTower size={15} aria-hidden="true" />
              {issuedDeploymentMethod === "kubernetes" ? "在 Kubernetes 集群执行" : "在 Linux 主机执行"}
            </strong>
            <small>本次显示后无法再次查看。命令有效 30 分钟，绑定成功后立即失效。</small>
            <small>命令不含一次性绑定码；执行时在终端提示处粘贴下方绑定码，绑定码只经标准输入，不写入 shell 历史。</small>
          </div>
          <label className="dashboard-field">
            <span>一次性绑定码（仅本次可见）</span>
            <input
              aria-label="一次性绑定码"
              value={issued.bindingToken}
              readOnly
              spellCheck={false}
              onFocus={(event) => event.currentTarget.select()}
            />
          </label>
          <textarea
            aria-label={issuedDeploymentMethod === "kubernetes" ? "Kubernetes 网关安装命令" : "Linux 网关安装命令"}
            value={installCommand}
            readOnly
            rows={4}
            spellCheck={false}
            onFocus={(event) => event.currentTarget.select()}
          />
          <div className="dashboard-decision-actions">
            <button
              type="button"
              className="dashboard-secondary-button"
              onClick={() => void copyCommand(installCommand)}
            >
              {commandCopied ? <Check size={15} aria-hidden="true" /> : <Clipboard size={15} aria-hidden="true" />}
              {commandCopied ? "已复制" : "复制安装命令"}
            </button>
            <button
              type="button"
              className="dashboard-secondary-button"
              onClick={() => void copyBindingToken(issued.bindingToken)}
            >
              {tokenCopied ? <Check size={15} aria-hidden="true" /> : <Clipboard size={15} aria-hidden="true" />}
              {tokenCopied ? "已复制" : "复制绑定码"}
            </button>
            <span className="dashboard-footnote">节点上线后，下方状态会自动更新。</span>
          </div>
        </div>
      ) : null}
    </section>

    <section className="dashboard-settings-section" data-gateway-list="">
      <header>
        <div>
          <h3>执行网关</h3>
          <small>注册节点、主备角色和最近心跳；平台不保存网关私钥。</small>
        </div>
      </header>
      {groups.length === 0 ? (
        <p className="dashboard-footnote">还没有执行网关。创建安装命令后，已注册的节点会显示在这里。</p>
      ) : (
        <div className="dashboard-settings-list">
          {groups.map((group) => (
            <article key={group.id} className="dashboard-settings-pool gateway-group" data-gateway-group={group.id}>
              <header>
                <div>
                  <strong>{group.displayName}</strong>
                  <small>
                    {publicGatewayEntry(group)
                      ? <a href={managementLaunchPath(companyId, group.id)} target="_blank" rel="noreferrer">打开网关</a>
                      : "等待节点上报公开入口"} · 配置版本 {group.configVersion}
                    {publicGatewayEntry(group) ? <> · <a href={managementLaunchPath(companyId, group.id, "versions")} target="_blank" rel="noreferrer">更新网关版本</a></> : null}
                  </small>
                </div>
                <span className={`dashboard-status ${group.nodes.some((node) => node.status === "online") ? "dashboard-status--positive" : "dashboard-status--neutral"}`}>
                  {group.nodes.some((node) => node.status === "online")
                    ? "节点在线"
                    : group.nodes.length > 0 ? "节点离线" : "等待节点上线"}
                </span>
              </header>
              <div className="gateway-group-maintenance" data-gateway-maintenance="">
                {renamingGroupId === group.id ? (
                  <div className="gateway-group-rename">
                    <label className="dashboard-field">
                      <span>新的网关组名称</span>
                      <input
                        aria-label="新的网关组名称"
                        value={renameValue}
                        onChange={(event) => setRenameValue(event.currentTarget.value)}
                        maxLength={191}
                        disabled={pending}
                      />
                    </label>
                    <button
                      type="button"
                      className="dashboard-primary-button"
                      aria-label="保存网关组名称"
                      disabled={pending || !renameValue.trim()}
                      onClick={() => void renameGroup(group)}
                    >
                      <Check aria-hidden="true" size={14} />保存
                    </button>
                    <button
                      type="button"
                      className="dashboard-secondary-button"
                      disabled={pending}
                      onClick={() => {
                        setRenamingGroupId(null);
                        setRenameValue("");
                      }}
                    >
                      取消
                    </button>
                  </div>
                ) : (
                  <div className="gateway-group-maintenance__actions">
                    <button
                      type="button"
                      className="dashboard-secondary-button"
                      aria-label={`重命名${group.displayName}`}
                      onClick={() => {
                        setRenamingGroupId(group.id);
                        setRenameValue(group.displayName);
                      }}
                    >
                      <Pencil aria-hidden="true" size={14} />重命名
                    </button>
                    <label className="gateway-group-role">
                      <span>新节点角色</span>
                      <select
                        aria-label="新节点角色"
                        value={reissueRoles[group.id] ?? "leader"}
                        onChange={(event) => setReissueRoles((current) => ({
                          ...current,
                          [group.id]: event.currentTarget.value as "leader" | "standby",
                        }))}
                      >
                        <option value="leader">主节点</option>
                        <option value="standby">备用节点</option>
                      </select>
                    </label>
                    {(reissueMethods[group.id] ?? "linux") === "kubernetes" ? (
                      <label className="gateway-group-role">
                        <span>Kubernetes namespace</span>
                        <input
                          aria-label={`新节点 Kubernetes namespace ${group.displayName}`}
                          value={reissueNamespaces[group.id] ?? DEFAULT_KUBERNETES_NAMESPACE}
                          onChange={(event) => setReissueNamespaces((current) => ({
                            ...current,
                            [group.id]: event.currentTarget.value,
                          }))}
                          pattern="[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
                          maxLength={63}
                          spellCheck={false}
                          required
                        />
                      </label>
                    ) : null}
                    <label className="gateway-group-role">
                      <span>新节点部署方式</span>
                      <select
                        aria-label="新节点部署方式"
                        value={reissueMethods[group.id] ?? "linux"}
                        onChange={(event) => setReissueMethods((current) => ({
                          ...current,
                          [group.id]: event.currentTarget.value as GatewayDeploymentMethod,
                        }))}
                      >
                        <option value="linux">Linux 主机</option>
                        <option value="kubernetes">Kubernetes 集群</option>
                      </select>
                    </label>
                    <button
                      type="button"
                      className="dashboard-secondary-button"
                      aria-label={`生成新安装命令${group.displayName}`}
                      disabled={pending || releaseUnavailable}
                      onClick={() => void reissueCommand(group)}
                    >
                      <RefreshCw aria-hidden="true" size={14} />生成新命令
                    </button>
                    <DangerConfirmDialog
                      triggerLabel="删除网关"
                      triggerAriaLabel={`删除网关组${group.displayName}`}
                      triggerIcon={<Trash2 aria-hidden="true" size={14} />}
                      title="删除网关组"
                      description={`请输入“${group.displayName}”确认。节点和一次性安装命令会立即失效；存在历史任务时保留脱敏审计记录并从管理列表归档。`}
                      actionLabel="确认删除网关组"
                      confirmationText={group.displayName}
                      confirmationLabel="输入网关组名称确认"
                      triggerAppearance="dashboard-secondary-button dashboard-secondary-button--danger"
                      onConfirm={() => removeGroup(group)}
                    />
                  </div>
                )}
              </div>
              {group.nodes.length === 0 ? (
                <p className="dashboard-footnote">绑定码已签发，正在等待第一个节点注册。</p>
              ) : (
                <div className="dashboard-settings-list gateway-node-list">
          {group.nodes.map((node) => (
                    <div key={node.id} className="dashboard-settings-row gateway-node-row">
                      <span className="dashboard-settings-row__icon"><ServerCog aria-hidden="true" size={16} /></span>
                      <span className="dashboard-settings-row__body">
                        <strong>{node.deviceId}</strong>
                        <small>{isPublicGatewayEndpoint(node.endpoint) ? `浏览器入口 ${node.endpoint}` : "浏览器入口未上报"} · 版本 {node.agentVersion ?? "未上报"}{node.imageDigest ? ` · 镜像 ${shortDigest(node.imageDigest)}` : ""} · {node.fingerprint}</small>
                      </span>
                      <span className="dashboard-settings-row__actions">
                        <span className={`dashboard-status ${node.status === "online" ? "dashboard-status--positive" : "dashboard-status--neutral"}`}>
                          {node.status === "revoked"
                            ? "已撤销"
                            : node.status === "online"
                              ? node.role === "leader" ? "主节点" : "备用节点"
                              : node.status === "offline" ? "已离线" : "正在排空"}
                        </span>
                        <small>{formatLastSeen(node.lastSeenAt)}</small>
                        {node.status !== "revoked" ? (
                          <button
                            type="button"
                            className="dashboard-secondary-button dashboard-secondary-button--danger"
                            aria-label={`撤销节点${node.deviceId}`}
                            disabled={pending}
                            onClick={() => void revokeNode(group, node)}
                          >
                            <ShieldOff aria-hidden="true" size={14} />撤销
                          </button>
                        ) : null}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </article>
          ))}
        </div>
      )}
      <GatewayMigrationPanel companyId={companyId} />
    </section>
  </>;
}

function managementLaunchPath(companyId: string, gatewayGroupId: string, target?: "versions"): string {
  const query = new URLSearchParams({ groupId: gatewayGroupId });
  if (target) query.set("target", target);
  return `/api/companies/${encodeURIComponent(companyId)}/gateway-groups/launch?${query.toString()}`;
}

type RequestResult =
  | { ok: true; payload: unknown }
  | { ok: false; status: number; message: string };

async function request(path: string, options?: RequestInit): Promise<RequestResult> {
  const response = await fetch(path, { cache: "no-store", ...options });
  const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      message: typeof payload?.message === "string" ? payload.message : "执行网关请求失败",
    };
  }
  return { ok: true, payload };
}

function parseRelease(payload: unknown): ReleaseConfig {
  const config = object(payload).config;
  const value = object(config);
  if (typeof value.imageReference !== "string"
    || typeof value.imageDigest !== "string"
    || typeof value.workerImageReference !== "string"
    || typeof value.workerImageDigest !== "string") {
    throw new Error("平台未返回有效的网关或 Worker 镜像");
  }
  return {
    imageReference: value.imageReference,
    imageDigest: value.imageDigest,
    workerImageReference: value.workerImageReference,
    workerImageDigest: value.workerImageDigest,
    kubernetesImagePullSecret: typeof value.kubernetesImagePullSecret === "string"
      ? value.kubernetesImagePullSecret
      : "harbor-registry",
    ...(typeof value.kubernetesStorageClass === "string"
      ? { kubernetesStorageClass: value.kubernetesStorageClass }
      : {}),
    kubernetesStorageSize: typeof value.kubernetesStorageSize === "string" ? value.kubernetesStorageSize : "20Gi",
    kubernetesWorkerDataClaim: typeof value.kubernetesWorkerDataClaim === "string"
      ? value.kubernetesWorkerDataClaim
      : "humanthread-worker-data",
  };
}

function parseGroups(payload: unknown): GatewayGroup[] {
  const groups = object(payload).groups;
  return Array.isArray(groups) ? groups as GatewayGroup[] : [];
}

function parseGroup(payload: unknown): GatewayGroup {
  const group = object(payload).group;
  if (!group || typeof object(group).id !== "string" || typeof object(group).displayName !== "string") {
    throw new Error("平台未返回有效的网关组状态");
  }
  return group as GatewayGroup;
}

function parseIssuedBinding(payload: unknown): IssuedBinding {
  const value = object(payload);
  if (typeof value.bindingToken !== "string"
    || typeof value.installCommand !== "string"
    || !value.group
    || !value.binding
    || !(
      value.installCommand.includes("/api/local-gateway/install/linux")
      || value.installCommand.includes("/api/local-gateway/install/kubernetes")
    )) {
    throw new Error("平台未返回有效的网关安装命令");
  }
  return value as unknown as IssuedBinding;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function upsertGroup(groups: GatewayGroup[], next: GatewayGroup): GatewayGroup[] {
  return [next, ...groups.filter((group) => group.id !== next.id)];
}

function replaceGroup(groups: GatewayGroup[], next: GatewayGroup): GatewayGroup[] {
  return groups.map((group) => group.id === next.id ? next : group);
}

function gatewayGroupsPath(companyId: string): string {
  return `/api/companies/${encodeURIComponent(companyId)}/gateway-groups`;
}

function shortDigest(digest: string): string {
  return `${digest.slice(0, 18)}…${digest.slice(-8)}`;
}

function formatLastSeen(value: string | null): string {
  if (!value) return "最近心跳未知";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "最近心跳未知";
  const local = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date);
  return `最近心跳 ${local}（北京时间）`;
}
