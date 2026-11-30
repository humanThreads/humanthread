import { getWorkbenchShellLoginProps } from "@/lib/workbench/workbench-avatar";
import { getWorkbenchCompanyFilters } from "@/lib/workbench/workbench-companies";
import { readLoopRunProjection } from "@/lib/orchestration/loop-read-model";
import { countActiveLoopRuns, formatLoopRunDuration, readLoopRunDetailFacts, summarizeLoopRunsForSpaces } from "@/lib/orchestration/loop-run-list";
import { loopStatusReasonLabel } from "@/lib/orchestration/loop-status-reason";
import { loadLoopDefinitionsForSpaces } from "../../loops/page";
import { requireWorkbenchSession } from "@/lib/workbench/workbench-route-auth";
import { WorkbenchShell } from "../../components/workbench-shell";
import { LoopRunContinueButton } from "../../components/loops/loop-run-continue-button";
import { ArrowLeft, CircleAlert, ExternalLink } from "lucide-react";
import Link from "next/link";

export const dynamic = "force-dynamic";
export const LOOP_RUN_CONTENT_MODE = "page" as const;
export const LOOP_RUN_PAGE_TITLE = "Loop 运行图";

const RUN_STATUS_LABELS: Record<string, string> = {
  created: "待启动",
  pending: "待启动",
  running: "运行中",
  waiting: "等待中",
  waiting_approval: "等待确认",
  paused: "已暂停",
  completed: "成功",
  succeeded: "成功",
  failed: "失败",
  exhausted: "预算耗尽",
  cancelled: "已取消",
};

const NODE_STATUS_LABELS: Record<string, string> = {
  created: "未开始",
  pending: "未开始",
  ready: "待执行",
  running: "运行中",
  waiting: "等待中",
  waiting_approval: "等待确认",
  paused: "已暂停",
  completed: "成功",
  succeeded: "成功",
  failed: "失败",
  exhausted: "预算耗尽",
  skipped: "已跳过",
  cancelled: "已取消",
};

const NODE_KIND_LABELS: Record<string, string> = {
  start: "入口",
  agent_action: "Agent 节点",
  platform_action: "平台节点",
  condition: "条件分支",
  policy_gate: "自动门禁",
  human_gate: "人工门禁",
  wait_callback: "等待事件",
  subloop_call: "SubLoop 调用",
  end: "终点",
};

function runStatusTone(status: string): string {
  if (status === "completed" || status === "succeeded") return "dashboard-status--positive";
  if (status === "failed" || status === "exhausted") return "dashboard-status--red";
  if (status === "cancelled") return "dashboard-status--neutral";
  if (status === "waiting" || status === "waiting_approval" || status === "paused") return "dashboard-status--amber";
  return "dashboard-status--blue";
}

function formatTimestamp(value: Date | null): string {
  if (!value) return "未记录";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(value);
}

function nodeStatusLabel(status: string): string {
  return NODE_STATUS_LABELS[status] ?? status;
}

function nodeTone(status: string): string {
  if (status === "completed" || status === "succeeded") return "dashboard-status--positive";
  if (status === "failed" || status === "exhausted") return "dashboard-status--red";
  if (status === "cancelled" || status === "skipped") return "dashboard-status--neutral";
  if (status === "waiting" || status === "waiting_approval" || status === "paused") return "dashboard-status--amber";
  return "dashboard-status--blue";
}

function nodeDetail(node: NonNullable<Awaited<ReturnType<typeof readLoopRunProjection>>>["nodes"][number]): string {
  const attempt = node.attempts.at(-1);
  if (node.waitingReason) return node.waitingReason;
  if (attempt?.executionPhase?.summary) return attempt.executionPhase.summary;
  if (attempt?.workerPoolDisplayName) return `${attempt.workerPoolDisplayName}${attempt.workerInstance ? ` · ${attempt.workerInstance}` : ""}`;
  if (attempt?.executionTarget) return attempt.executionTarget;
  if (node.type === "start" || node.type === "end") return "流程边界";
  if (node.type === "human_gate") return "等待人工裁决";
  if (node.type === "subloop_call") return "调用任务 SubLoop";
  if (node.type === "agent_action") return "等待 Agent 执行";
  return "等待前序节点完成";
}

function nodeDuration(node: NonNullable<Awaited<ReturnType<typeof readLoopRunProjection>>>["nodes"][number]): string {
  const attempt = node.attempts.at(-1);
  if (!attempt?.startedAt) return "—";
  return formatLoopRunDuration(
    new Date(attempt.startedAt),
    attempt.finishedAt ? new Date(attempt.finishedAt) : new Date(),
  );
}

export default async function LoopRunPage({
  params,
}: {
  params: Promise<{ loopRunId: string }>;
}) {
  const { loopRunId } = await params;
  const requestedPath = `/loop-runs/${encodeURIComponent(loopRunId)}`;
  const { session } = await requireWorkbenchSession(requestedPath);
  const [projection, filters, facts] = await Promise.all([
    readLoopRunProjection({ userId: session.context.userId, loopRunId }),
    getWorkbenchCompanyFilters({ userId: session.context.userId }),
    readLoopRunDetailFacts(loopRunId),
  ]);
  const spaceIds = filters.flatMap((filter) => filter.spaceId ? [filter.spaceId] : []);
  const runSummary = await summarizeLoopRunsForSpaces({ spaceIds });
  const activeRunCount = countActiveLoopRuns(runSummary);
  const scopedDefinitions = await loadLoopDefinitionsForSpaces({ userId: session.context.userId, spaceIds, scope: "task" });
  const fallbackDefinitions = scopedDefinitions.ok && scopedDefinitions.definitions.length === 0
    ? await loadLoopDefinitionsForSpaces({ userId: session.context.userId, spaceIds, scope: "project" })
    : null;
  const definitionCount = fallbackDefinitions?.ok
    ? fallbackDefinitions.definitions.length
    : scopedDefinitions.ok ? scopedDefinitions.definitions.length : 0;

  const approvalCount = (projection.pendingApprovals ?? []).length;
  const artifactCount = projection.nodes.reduce((count, node) => count + node.attempts.filter((attempt) => attempt.result !== null && attempt.result !== undefined).length, 0);
  const statusLabel = RUN_STATUS_LABELS[projection.run.status] ?? projection.run.status;
  const targetLabel = facts?.targetLabel ?? projection.run.executionTarget?.displayName ?? "未指定";
  const targetDetail = facts?.targetDetail && facts.targetDetail !== targetLabel ? facts.targetDetail : null;

  return (
    <WorkbenchShell
      activeKey="loops"
      title={facts?.definitionName ?? LOOP_RUN_PAGE_TITLE}
      subtitle=""
      contentMode={LOOP_RUN_CONTENT_MODE}
      loginEmail={session.loginEmail}
      spaceFilters={filters}
      {...getWorkbenchShellLoginProps(session)}
    >
      <div className="dashboard-tabs" role="tablist" aria-label="Loop 中心视图">
        <Link role="tab" aria-selected={false} href="/loops">定义与发布<em>{definitionCount}</em></Link>
        <Link className="is-active" aria-current="page" role="tab" aria-selected aria-label={`运行记录，进行中与等待确认 ${activeRunCount} 条`} href="/loops?tab=runs">运行记录<em>{activeRunCount}</em></Link>
      </div>
      <div className="dashboard-tab-panels">
      <section className="dashboard-tab-panel" role="tabpanel" aria-label="运行记录">
      <section className="dashboard-view-panel dashboard-loop-runs">
        <header className="dashboard-loop-runs__head">
          <div className="dashboard-loop-runs__detail-main">
            <Link className="dashboard-icon-button" href="/loops?tab=runs" aria-label="返回运行记录" title="返回运行记录"><ArrowLeft aria-hidden="true" /></Link>
            <span>
              <h2>{facts?.definitionName ?? "Loop 运行"}</h2>
              <small>{[projection.run.id, facts?.definitionVersion, `投影 v${projection.projectionVersion}`].filter(Boolean).join(" · ")}</small>
            </span>
          </div>
          <span className={`dashboard-status ${runStatusTone(projection.run.status)}`}>{statusLabel}</span>
        </header>
        {projection.run.statusReason ? (
          <p className="dashboard-footnote" data-tone="amber">
            {loopStatusReasonLabel(projection.run.statusReason) ?? projection.run.statusReason}
          </p>
        ) : null}
        <dl className="dashboard-loop-facts">
          <div>
            <dt>关联任务</dt>
            <dd>
              {facts?.taskId ? (
                <Link href={`/tasks/${encodeURIComponent(facts.taskId)}`}>{[facts.taskShortId, facts.taskTitle].filter(Boolean).join(" · ")}</Link>
              ) : (
                <span>{facts?.taskShortId ? `${facts.taskShortId} · ${facts.taskTitle ?? ""}` : "无关联任务"}</span>
              )}
            </dd>
          </div>
          <div><dt>执行目标</dt><dd>{targetLabel}{targetDetail ? <small>{targetDetail}</small> : null}</dd></div>
          <div><dt>触发方式</dt><dd>{facts?.triggerLabel ?? "手动触发"}</dd></div>
          <div><dt>发起人</dt><dd>{facts?.actorName ?? "系统"}</dd></div>
          <div><dt>开始时间</dt><dd>{formatTimestamp(facts?.startedAt ?? facts?.createdAt ?? null)}</dd></div>
          <div><dt>总耗时</dt><dd>{facts?.durationMs === null || facts?.durationMs === undefined ? "—" : formatLoopRunDuration(new Date(0), new Date(facts.durationMs))}</dd></div>
        </dl>
        {["failed", "exhausted", "cancelled", "waiting"].includes(projection.run.status) && !projection.parentRun && (projection.run.taskId || facts?.taskId) ? (
          <section className="dashboard-loop-block" aria-label="Loop 失败恢复">
            <header><strong>失败恢复</strong><small>从失败节点继续</small></header>
            <p className="dashboard-footnote">
              <LoopRunContinueButton loopRunId={projection.run.id} />
            </p>
            <p className="dashboard-footnote">
              继续操作仅从失败节点重新执行，已成功节点保留；转换次数、重复次数、回边计数与进度指纹全部归零，失败节点的尝试次数从 1 重新开始。
            </p>
          </section>
        ) : null}
        {facts?.openIntervention ? (
          <section className="dashboard-loop-block dashboard-loop-intervention" aria-label="等待人工介入">
            <header><strong>等待人工介入</strong><small>{facts.openIntervention.nodeLabel ?? facts.openIntervention.nodeKey ?? "当前节点"}</small></header>
            <p className="dashboard-footnote">
              <CircleAlert aria-hidden="true" className="h-3.5 w-3.5" />{loopStatusReasonLabel(facts.openIntervention.statusReason) ?? "运行正在等待人工处理。"}
            </p>
            <div className="dashboard-loop-artifacts">
              {facts.taskId ? (
                <Link
                  className="dashboard-secondary-button"
                  data-primary="true"
                  href={`/tasks/${encodeURIComponent(facts.taskId)}?section=Loop`}
                >
                  <ExternalLink aria-hidden="true" className="h-3.5 w-3.5" />去任务页处理这项介入
                </Link>
              ) : null}
            </div>
            <p className="dashboard-footnote">
              {facts.taskId
                ? "本页只读展示运行状态。提交决策、补齐依赖或终止运行都在关联任务页的「Loop」标签内完成。"
                : "本页只读展示运行状态。该运行没有关联任务，请从 Loop 定义页或所属项目处理这项介入。"}
            </p>
          </section>
        ) : null}
        <section className="dashboard-loop-block" aria-label="节点执行">
          <header><strong>节点执行</strong><small>{projection.nodes.length} 个节点</small></header>
          {projection.nodes.length > 0 ? (
            <ol className="dashboard-loop-node-list">
              {projection.nodes.map((node, index) => (
                <li key={node.nodeKey} className="dashboard-loop-node" data-tone={node.status === "failed" ? "amber" : node.type === "human_gate" ? "amber" : node.type === "subloop_call" ? "blue" : "neutral"}>
                  <span className="dashboard-loop-node__index">{index + 1}</span>
                  <span className="dashboard-loop-node__body">
                    <strong>{node.label}</strong>
                    <small>{NODE_KIND_LABELS[node.type] ?? node.type} · {nodeDetail(node)}</small>
                  </span>
                  <span className={`dashboard-status ${nodeTone(node.status)}`}>{nodeStatusLabel(node.status)}</span>
                  <span className="dashboard-loop-node__duration">{nodeDuration(node)}</span>
                </li>
              ))}
            </ol>
          ) : (
            <p className="dashboard-footnote">该运行尚未生成节点执行记录。</p>
          )}
        </section>
        <section className="dashboard-loop-block" aria-label="审批">
          <header><strong>审批</strong><small>{approvalCount} 项</small></header>
          {approvalCount > 0 ? (
            <div className="dashboard-loop-approvals">
              {(projection.pendingApprovals ?? []).map((approval) => (
                <div key={approval.id}>
                  <span><strong>{approval.nodeLabel ?? approval.loopLabel ?? approval.type}</strong><small>{approval.prompt ?? approval.policyReason}</small></span>
                  <span className="dashboard-status dashboard-status--amber">待处理</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="dashboard-footnote">该运行没有待处理的人工门禁，全部节点由策略自动裁决。</p>
          )}
        </section>
        <section className="dashboard-loop-block" aria-label="产物">
          <header><strong>产物</strong><small>{artifactCount} 个</small></header>
          {artifactCount > 0 ? (
            <div className="dashboard-loop-artifacts">
              {projection.nodes.flatMap((node) => node.attempts
                .filter((attempt) => attempt.result !== null && attempt.result !== undefined)
                .map((attempt) => (
                  facts?.taskId ? (
                    <Link
                      key={attempt.attemptId}
                      className="dashboard-secondary-button"
                      href={`/tasks/${encodeURIComponent(facts.taskId)}?section=Loop`}
                      title={`在任务页查看节点 ${node.label} 第 ${attempt.attempt} 次尝试的产出`}
                    >
                      {node.label}<em>第 {attempt.attempt} 次尝试</em>
                    </Link>
                  ) : (
                    <span
                      key={attempt.attemptId}
                      className="dashboard-secondary-button"
                      title={`节点 ${node.label} 第 ${attempt.attempt} 次尝试产生了结果`}
                    >
                      {node.label}<em>第 {attempt.attempt} 次尝试</em>
                    </span>
                  )
                )))}
            </div>
          ) : (
            <p className="dashboard-footnote">该运行尚未产出可展示的执行结果。</p>
          )}
        </section>
      </section>
      </section>
      </div>
    </WorkbenchShell>
  );
}
