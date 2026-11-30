"use client";

import { ArrowRightLeft, KeyRound, Link2, LoaderCircle, RadioTower, Unlink } from "lucide-react";
import { useEffect, useState } from "react";

import { StatusPill, WorkbenchButton } from "../workbench-ui";

type GatewayNode = {
  id: string;
  deviceId: string;
  role: "leader" | "standby";
  status: "online" | "offline" | "draining" | "revoked";
  endpoint: string | null;
  lastSeenAt: string | null;
};

type GatewayGroup = {
  id: string;
  displayName: string;
  status: "degraded" | "blocked_ha" | "ready" | "standby";
  endpointHints: string[];
  configVersion: number;
  nodes: GatewayNode[];
};

type ProjectGatewayBinding = {
  projectId: string;
  gatewayGroupId: string;
  displayName: string;
  status: "active";
  configVersion: number;
  updatedAt: string;
};

type GatewayState = {
  binding: ProjectGatewayBinding | null;
  groups: GatewayGroup[];
};

export function ProjectExecutionGateway({ projectId, companyId, canEdit }: {
  projectId: string;
  companyId?: string | null;
  canEdit: boolean;
}) {
  const [state, setState] = useState<GatewayState | null>(null);
  const [pendingGroupId, setPendingGroupId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void readState(projectId).then((next) => {
      if (!cancelled) setState(next);
    }).catch((error) => {
      if (!cancelled) setNotice(error instanceof Error ? error.message : "无法读取项目执行网关");
    });
    return () => { cancelled = true; };
  }, [projectId]);

  async function reload() {
    setState(await readState(projectId));
  }

  async function bind(group: GatewayGroup) {
    const node = selectBindingNode(group);
    if (!node) {
      setNotice("该网关没有可用的在线节点，请先在公司的执行网关页面检查节点状态。");
      return;
    }
    setPendingGroupId(group.id);
    setNotice(null);
    try {
      const result = await request(projectId, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ gatewayId: node.id }),
      });
      if (!result.ok) throw new Error(result.message);
      await reload();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "无法绑定执行网关");
    } finally {
      setPendingGroupId(null);
    }
  }

  async function unbind() {
    setPendingGroupId("unbind");
    setNotice(null);
    try {
      const result = await request(projectId, { method: "DELETE" });
      if (!result.ok) throw new Error(result.message);
      await reload();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "无法解绑执行网关");
    } finally {
      setPendingGroupId(null);
    }
  }

  return <section className="dashboard-detail-section" data-project-execution-gateway="">
    <header>
      <div>
        <strong>项目执行网关</strong>
        <small>绑定后，该项目的任务只由所选公司执行网关领取；切换或解绑前必须结束执行中的任务。</small>
      </div>
      {state && canEdit ? <WorkbenchButton size="small" variant="secondary" onClick={() => void reload()}>
        <RadioTower size={14} aria-hidden="true" />
        刷新状态
      </WorkbenchButton> : null}
    </header>

    {notice ? <p role="alert" className="mb-3 border-l-2 border-[#cf222e] bg-[#ffebe9] px-3 py-2 text-sm text-[#82071e]">{notice}</p> : null}

    {!state ? <div className="flex items-center gap-2 py-6 text-sm text-[#5d6b83]"><LoaderCircle className="animate-spin" size={16} />正在读取执行网关</div> : <>
      {state.binding ? <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-y border-[#dde4ee] py-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-[#ddf4ff] text-[#0969da]"><Link2 size={18} /></span>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-[#17233a]">当前绑定：{state.binding.displayName}</p>
            <p className="mt-1 text-xs text-[#5d6b83]">配置版本 {state.binding.configVersion} · 更新于 {formatDate(state.binding.updatedAt)}</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <StatusPill tone="success">已绑定</StatusPill>
          {companyId && canEdit ? <WorkbenchButton
            href={`/api/companies/${encodeURIComponent(companyId)}/gateway-groups/launch?groupId=${encodeURIComponent(state.binding.gatewayGroupId)}&projectId=${encodeURIComponent(projectId)}`}
            size="small"
            variant="secondary"
          >
            <KeyRound size={14} aria-hidden="true" />
            管理凭证与模型站点
          </WorkbenchButton> : null}
          {canEdit ? <WorkbenchButton size="small" variant="danger" disabled={pendingGroupId !== null} onClick={() => void unbind()}>
            {pendingGroupId === "unbind" ? <LoaderCircle className="animate-spin" size={14} /> : <Unlink size={14} />}
            解绑执行网关
          </WorkbenchButton> : null}
        </div>
      </div> : <div className="mb-4 border-y border-[#dde4ee] py-3">
        <p className="text-sm font-semibold text-[#17233a]">尚未绑定执行网关</p>
        <p className="mt-1 text-xs leading-5 text-[#5d6b83]">未绑定时继续使用项目现有执行配置；绑定后旧 Worker claim 将不再领取该项目的任务。</p>
      </div>}

      {state.groups.length === 0 ? <div className="dashboard-empty">
        <strong>暂无可用执行网关</strong>
        <small>请先由公司 owner 或 admin 创建执行网关并确认至少一个节点在线。</small>
        {companyId && canEdit ? <WorkbenchButton href={`/companies/${encodeURIComponent(companyId)}/gateway-operations`} size="small" variant="primary">管理执行网关</WorkbenchButton> : null}
      </div> : <div className="grid gap-3">
        {state.groups.map((group) => {
          const active = state.binding?.gatewayGroupId === group.id;
          const node = selectBindingNode(group);
          return <article key={group.id} className="flex flex-wrap items-center justify-between gap-3 border border-[#ccd5e1] bg-white px-3 py-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <strong className="text-sm text-[#17233a]">{group.displayName}</strong>
                <StatusPill tone={group.status === "ready" ? "success" : group.status === "standby" ? "warning" : "danger"}>{gatewayStatusLabel(group.status)}</StatusPill>
                {active ? <StatusPill tone="blue">当前</StatusPill> : null}
              </div>
              <p className="mt-1 text-xs text-[#5d6b83]">{group.nodes.filter((candidate) => candidate.status === "online").length} 个在线节点 · 配置版本 {group.configVersion}</p>
            </div>
            {canEdit && !active ? <WorkbenchButton size="small" variant="secondary" disabled={!node || pendingGroupId !== null} onClick={() => void bind(group)}>
              {pendingGroupId === group.id ? <LoaderCircle className="animate-spin" size={14} /> : <ArrowRightLeft size={14} />}
              {state.binding ? `切换到${group.displayName}` : `绑定${group.displayName}`}
            </WorkbenchButton> : null}
          </article>;
        })}
      </div>}
    </>}
  </section>;
}

function selectBindingNode(group: GatewayGroup): GatewayNode | null {
  return group.nodes.find((node) => node.status === "online" && node.role === "leader")
    ?? group.nodes.find((node) => node.status === "online")
    ?? null;
}

async function readState(projectId: string): Promise<GatewayState> {
  const result = await request(projectId);
  if (!result.ok) throw new Error(result.message);
  const payload = object(result.payload);
  const value = object(payload.result);
  return {
    binding: value.binding === null ? null : parseBinding(value.binding),
    groups: Array.isArray(value.groups) ? value.groups as GatewayGroup[] : [],
  };
}

async function request(projectId: string, options?: RequestInit): Promise<
  { ok: true; payload: unknown } | { ok: false; status: number; message: string }
> {
  const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/execution-gateway`, {
    cache: "no-store",
    ...options,
  });
  const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      message: typeof payload?.error === "string" ? payload.error : "执行网关请求失败",
    };
  }
  return { ok: true, payload };
}

function parseBinding(value: unknown): ProjectGatewayBinding {
  const binding = object(value);
  if (typeof binding.projectId !== "string"
    || typeof binding.gatewayGroupId !== "string"
    || typeof binding.displayName !== "string"
    || typeof binding.configVersion !== "number"
    || typeof binding.updatedAt !== "string") {
    throw new Error("平台未返回有效的项目网关绑定");
  }
  return binding as unknown as ProjectGatewayBinding;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function gatewayStatusLabel(status: GatewayGroup["status"]): string {
  return ({ degraded: "降级", blocked_ha: "HA 阻塞", ready: "可用", standby: "待命" })[status];
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 16).replace("T", " ") : "未知";
}
