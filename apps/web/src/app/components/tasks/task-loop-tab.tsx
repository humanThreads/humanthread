"use client";

import type { WorkflowInteractionField, WorkflowInteractionView } from "@humanthread/shared";
import type { LoopRunProjection } from "../../../lib/orchestration/loop-read-model";
import { Ban, CheckCircle2, CircleAlert, Clock3, ExternalLink, Pause, Play, RefreshCw, Workflow } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { WorkflowApprovalControls } from "../loops/workflow-approval-controls";
import { WorkbenchButton } from "../workbench-ui";
import { WorkflowInteractionComposer } from "../loops/workflow-interaction-composer";
import { WorkflowInteractionThread } from "../loops/workflow-interaction-thread";
import { TaskAutomation } from "./task-automation";
import { createTaskCommandId } from "../../../lib/tasks/task-command-id";

type TaskLoopRun = {
  id: string;
  status: string;
  statusReason?: string | null;
  currentIteration: number;
  stopReason: string | null;
  version: number;
  progress?: { completed: number; total: number; percent?: number };
  pendingInteraction?: { id: string; kind: string; status: string } | null;
};

type TaskLoopTabProps = {
  taskId: string;
  version: number;
  canDispatch: boolean;
  showAutomation?: boolean;
  agentProfiles: readonly { id: string; name: string; provider: string; status: string }[];
  agentRun: { id: string; status: string; createdAt: Date | string; agentProfile: { id: string; name: string; provider: string } } | null;
  loopRun: TaskLoopRun | null;
  onVersionChange(version: number): void;
};

type InteractionCapabilities = {
  canReply?: boolean;
  canConfirm?: boolean;
  canDecideApproval?: boolean;
};

export function TaskLoopTab({ taskId, version, canDispatch, showAutomation = true, agentProfiles, agentRun, loopRun, onVersionChange }: TaskLoopTabProps) {
  const [projection, setProjection] = useState<LoopRunProjection | null>(null);
  const [interaction, setInteraction] = useState<WorkflowInteractionView | null>(null);
  const [globalCapabilities, setGlobalCapabilities] = useState<InteractionCapabilities>({});
  const [loading, setLoading] = useState(Boolean(loopRun));
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!loopRun) {
      setProjection(null);
      setInteraction(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const [projectionResponse, interactionsResponse] = await Promise.all([
        fetch(`/api/loop-runs/${encodeURIComponent(loopRun.id)}`, { headers: { accept: "application/json" } }),
        fetch(`/api/loop-runs/${encodeURIComponent(loopRun.id)}/interactions`, { headers: { accept: "application/json" } }),
      ]);
      if (!projectionResponse.ok || !interactionsResponse.ok) throw new Error("Loop 运行详情暂不可用");
      const projectionBody = await projectionResponse.json() as { result?: LoopRunProjection };
      const interactionBody = await interactionsResponse.json() as { interactions?: WorkflowInteractionView[]; capabilities?: InteractionCapabilities };
      const interactions = Array.isArray(interactionBody.interactions) ? interactionBody.interactions : [];
      setProjection(projectionBody.result ?? null);
      setInteraction(interactions.find((item) => item.status === "open") ?? interactions.at(-1) ?? null);
      setGlobalCapabilities(interactionBody.capabilities ?? {});
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Loop 运行详情暂不可用");
    } finally {
      setLoading(false);
    }
  }, [loopRun]);

  useEffect(() => {
    const initialLoad = window.setTimeout(() => void load(), 0);
    if (!loopRun) return () => window.clearTimeout(initialLoad);
    const timer = window.setInterval(() => void load(), 10_000);
    return () => {
      window.clearTimeout(initialLoad);
      window.clearInterval(timer);
    };
  }, [load, loopRun]);

  // 运行页已经有等待横幅，任务页没有；用户看不到入口的直接原因就在这里。
  // Run 原因优先（与等待同事务写入），节点原因与投影未加载时的 loopRun 快照兜底。
  const tuiPageInteractionId = useMemo(() => tuiPageInteractionIdOf({
    ...(projection === null ? {} : { projectionStatus: projection.run.status }),
    reasons: [
      projection?.run.statusReason,
      ...(projection?.nodes ?? []).map((node) => node.waitingReason),
      // 投影可能比任务快照晚一拍；两条来源都带上，入口才不会一闪而过。
      loopRun?.statusReason,
    ],
  }), [loopRun?.statusReason, projection]);

  const mutateInteraction = useCallback(async (path: string, body: Record<string, unknown>) => {
    if (!loopRun || !interaction) return;
    const response = await fetch(`/api/loop-runs/${encodeURIComponent(loopRun.id)}/interactions/${encodeURIComponent(interaction.id)}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
    const result = await response.json() as { ok?: boolean; error?: string };
    if (!response.ok || result.ok !== true) throw new Error(result.error ?? "交互更新失败");
    await load();
  }, [interaction, load, loopRun]);

  const progress = useMemo(() => {
    if (projection) {
      const total = projection.nodes.length;
      const completed = projection.nodes.filter((node) => ["completed", "succeeded", "skipped"].includes(node.status)).length;
      return { completed, total, percent: total > 0 ? Math.round((completed / total) * 100) : projection.run.status === "completed" ? 100 : 0 };
    }
    return loopRun?.progress ?? { completed: 0, total: 0, percent: 0 };
  }, [loopRun, projection]);

  const selectedRecoveryNodeKey = projection?.nodes.find((node) => ["failed", "blocked"].includes(node.status))?.nodeKey
    ?? projection?.nodes.find((node) => !["completed", "succeeded", "skipped"].includes(node.status))?.nodeKey
    ?? "start";

  const fields = interactionFields(interaction);
  const interactionCapabilities = interaction?.capabilities;
  const actionForApi = (action: "resume_checkpoint" | "route_upstream" | "terminate") => action === "route_upstream"
    ? { type: action, targetNodeKey: selectedRecoveryNodeKey }
    : { type: action };

  return <div className="dashboard-detail-grid dashboard-detail-stack dashboard-task-loop-workspace" aria-label="任务 Loop 工作区">
    <section className="dashboard-detail-section dashboard-loop-binding-section">
      <header><strong>绑定 Loop</strong><small>{loopRun ? runStatusLabel(projection?.run.status ?? loopRun.status) : "未启动"}</small></header>
      <div className="dashboard-detail-loop">
        {loopRun ? <div className="dashboard-loop-progress-head"><div><span>{progress.completed}/{progress.total || "-"} 节点完成</span><strong>{progress.percent}%</strong></div><div className="dashboard-progress" role="progressbar" aria-label={`Loop 运行进度 ${progress.percent}%`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.percent}><i style={{ width: `${progress.percent}%` }} /></div><div className="dashboard-detail-meta"><span>运行 {loopRun.id}</span><span>迭代 {loopRun.currentIteration}</span>{loopRun.stopReason ? <span>{loopRun.stopReason}</span> : null}<button type="button" onClick={() => void load()}><RefreshCw aria-hidden="true" />刷新</button></div></div> : <p className="dashboard-footnote">尚未启动 Loop，启动后可在这里查看运行进度、开放讨论和人工介入。</p>}
        {showAutomation ? <div className="dashboard-loop-automation-block"><TaskAutomation
          taskId={taskId}
          version={version}
          canDispatch={canDispatch}
          agentProfiles={agentProfiles}
          agentRun={agentRun}
          loopRun={loopRun}
          onVersionChange={onVersionChange}
        /></div> : null}
      </div>
    </section>
    {loopRun && tuiPageInteractionId ? <section className="dashboard-detail-section" aria-label="页面交互等待">
      <header><strong>等待项目成员提交页面</strong><small>执行 Worker 保持占用</small></header>
      <div className="dashboard-detail-message"><span><Clock3 aria-hidden="true" />页面提交后自动继续，本次等待不会超时。</span><WorkbenchButton
        className="ml-auto shrink-0"
        href={`/loop-interactions/${encodeURIComponent(tuiPageInteractionId)}`}
        size="small"
        target="_blank"
        rel="noreferrer"
        variant="primary"
      ><ExternalLink aria-hidden="true" className="h-3.5 w-3.5" />打开页面</WorkbenchButton></div>
    </section> : null}
    {loopRun && projection?.nodes.length ? <section className="dashboard-detail-section">
      <header><strong>运行记录</strong><small>{projection.nodes.length} 个节点</small></header>
      <div className="dashboard-loop-run-records">
        {projection.nodes.map((node) => { const startedAt = node.attempts.at(-1)?.startedAt ?? null; return <div key={node.nodeKey}><span><Workflow aria-hidden="true" /><strong>{node.label || node.nodeKey}</strong></span><span>{runStatusLabel(node.status)}</span><small>{startedAt ? new Date(startedAt).toLocaleString("zh-CN") : "未开始"}</small></div>; })}
      </div>
    </section> : null}
    {loopRun ? <section className="dashboard-detail-section" aria-label="Loop 开放讨论与人工介入">
      <header><strong>开放讨论与人工介入</strong><small>{interaction ? "待处理" : "无待处理项"}</small></header>
      {loading && !interaction ? <div className="dashboard-footnote" role="status">正在加载 Loop 交互...</div> : null}
      {error ? <div className="dashboard-detail-message" role="alert">{error}</div> : null}
      {interaction ? <><WorkflowInteractionThread interaction={interaction} /><WorkflowInteractionComposer key={interaction.id} interaction={interaction} fields={fields} enabled={interactionCapabilities?.canReply === true} onSubmit={(message) => mutateInteraction("/messages", { commandId: createTaskCommandId(), message })} /><WorkflowApprovalControls interaction={interaction} canConfirm={globalCapabilities.canConfirm === true} canDecideApproval={globalCapabilities.canDecideApproval === true} onConfirm={(reason) => mutateInteraction("/confirm", { commandId: createTaskCommandId(), expectedVersion: interaction.version, reason })} onDecide={(decision, reason, selectedEdgeId) => mutateInteraction("/decision", { commandId: createTaskCommandId(), expectedVersion: interaction.version, decision, reason, selectedEdgeId })} onConfirmPosition={() => mutateInteraction("/speaker-confirmation", { commandId: createTaskCommandId() })} onSubmitIntervention={(action, reason, manualConflict) => mutateInteraction("/submit", { commandId: createTaskCommandId(), expectedVersion: interaction.version, action: actionForApi(action), reason, manualConflict })} onDelegateConflictSpeaker={(speakerUserId) => mutateInteraction("/conflict-speaker", { commandId: createTaskCommandId(), expectedVersion: interaction.version, speakerUserId })} /></> : <p className="dashboard-footnote">当前没有开放讨论或人工介入。</p>}
    </section> : null}
  </div>;
}

function RunStatusIcon({ status }: { status: string }) {
  const Icon = status === "running" ? Play : status === "paused" ? Pause : status === "cancelled" ? Ban : status === "failed" || status === "exhausted" ? CircleAlert : status === "completed" ? CheckCircle2 : Clock3;
  return <Icon aria-label={`Loop 状态：${runStatusLabel(status)}`} className="ml-auto h-4 w-4 text-[#5d6b83]" />;
}

function runStatusLabel(status: string) {
  return ({ pending: "待启动", running: "进行中", waiting: "等待中", paused: "已暂停", cancelled: "已中止", failed: "失败", exhausted: "失败", completed: "已完成" } as Record<string, string>)[status] ?? status;
}

/**
 * Resolves the page interaction that currently blocks this Run. Mirrors the run
 * viewer so the task page and the run page agree on the same identity.
 */
function tuiPageInteractionIdOf(input: {
  /** Projection status gates the entry; the task snapshot may still be stale. */
  projectionStatus?: string;
  reasons: Array<string | null | undefined>;
}): string | null {
  if (input.projectionStatus !== undefined && input.projectionStatus !== "waiting") return null;
  for (const candidate of input.reasons) {
    const match = /^tui_page_interaction:([a-f0-9]{32})$/u.exec(candidate?.trim() ?? "");
    if (match?.[1]) return match[1];
  }
  return null;
}

function interactionFields(interaction: WorkflowInteractionView | null): WorkflowInteractionField[] {
  const policy = interaction?.policySnapshot && typeof interaction.policySnapshot === "object" ? interaction.policySnapshot as Record<string, unknown> : {};
  return Array.isArray(policy.structuredFields) ? policy.structuredFields as WorkflowInteractionField[] : [];
}
