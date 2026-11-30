"use client";

import type { SmartTeamRun, SmartTeamRunInspection, SmartTeamRunStep, SmartTeamRunEvent } from "@humanthread/orchestration-core";
import Link from "next/link";
import { useId } from "react";
import { useRouter } from "next/navigation";
import styles from "./smart-team-workbench.module.css";

export interface SmartTeamWorkbenchTeam {
  id: string;
  name: string;
  version: number;
  humanCount: number;
  agentCount: number;
}

export interface SmartTeamWorkbenchRun {
  id: string;
  definitionId: string;
  task: { id: string; shortId: string | null; title: string; createdAt: string; priority: number };
  state: SmartTeamRun;
  inspection: SmartTeamRunInspection;
  ownGateKeys: readonly string[];
}

export interface SmartTeamWorkbenchProps {
  projectId: string;
  mayManage: boolean;
  teamId?: string;
  teams: readonly SmartTeamWorkbenchTeam[];
  runs: readonly SmartTeamWorkbenchRun[];
  now?: string;
  people?: readonly { id: string; name: string }[];
  hasMore?: boolean;
  nextHref?: string;
}

type Run = SmartTeamWorkbenchRun;
type DefinitionStep = SmartTeamRun["definition"]["steps"][number];
type Current = { run: Run; step: SmartTeamRunStep; definition: DefinitionStep };
type AgentNode = Current & { state: "running" | "queued" };
const blockerLabels: Record<Run["inspection"]["blockers"][number]["code"], string> = {
  step_failed: "步骤执行失败", executor_not_configured: "执行器未配置或未就绪",
  missing_approver: "暂无可用审批人", missing_human_assignee: "暂无可用负责人",
};
const eventLabels: Record<SmartTeamRunEvent["type"], string> = {
  step_queued: "进入队列", step_started: "开始执行", step_succeeded: "执行成功", step_failed: "执行失败", step_retried: "重新尝试",
  step_reassigned: "已改派", step_stopped: "已停止", step_invalidated: "已失效", gate_opened: "等待审批", gate_approved: "审核通过",
  gate_returned: "审批退回", rework_requested: "要求返工", pause_requested: "请求暂停", paused: "已暂停", resumed: "已恢复", handoff_recorded: "已记录交接",
};
const dateLabel = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", weekday: "short" });
const dayKey = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });
const clock = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const timestamp = (value?: string) => value ? Date.parse(value) : Number.NaN;
const day = (value: string | undefined) => Number.isFinite(timestamp(value)) ? dayKey.format(new Date(value!)) : undefined;
const date = (value?: string) => {
  if (!Number.isFinite(timestamp(value))) return undefined;
  const parts = Object.fromEntries(dateLabel.formatToParts(new Date(value!)).map(({ type, value: part }) => [type, part]));
  return `${parts.month}-${parts.day} ${parts.weekday}`;
};
const time = (value?: string) => Number.isFinite(timestamp(value)) ? clock.format(new Date(value!)) : "—";
const currentAttempt = (step: SmartTeamRunStep) => step.attempts.findLast(({ round, attempt }) => round === step.round && attempt === step.attempt);
const stepName = (run: Run, key?: string) => key ? run.state.definition.steps.find((step) => step.key === key)?.name ?? key : null;
const statusRank = { running: 0, queued: 1 } as const;
const linkClass = `${styles.button} dashboard-smart-team-workbench-link`;

function getCurrent(run: Run, key: string): Current | undefined {
  const step = run.state.steps.find((item) => item.key === key);
  const definition = run.state.definition.steps.find((item) => item.key === key);
  return step && definition ? { run, step, definition } : undefined;
}

function latestQueued(node: Current) {
  return node.run.state.events.findLast((event) => event.type === "step_queued" && event.stepKey === node.step.key &&
    event.round === node.step.round && event.attempt === node.step.attempt)?.at;
}

function collectAgentNodes(runs: readonly Run[]) {
  const result: AgentNode[] = [];
  for (const run of runs) {
    if (run.inspection.status === "accepted") continue;
    for (const definition of run.state.definition.steps) {
      if (definition.kind !== "agent") continue;
      const step = run.state.steps.find((item) => item.key === definition.key);
      if (!step || step.assigneeId) continue; // Human takeover is not an Agent execution.
      const attempt = currentAttempt(step);
      const blocked = run.inspection.blockers.some((blocker) => blocker.stepKey === step.key);
      if (step.status === "running" && attempt?.actorKind === "executor" && attempt.status === "open" && !blocked) {
        result.push({ run, definition, step, state: "running" });
      } else if (step.status === "queued" && run.inspection.queuedStepKeys.includes(step.key) && !blocked) {
        result.push({ run, definition, step, state: "queued" });
      }
    }
  }
  return result.sort((a, b) => statusRank[a.state] - statusRank[b.state] || b.run.task.priority - a.run.task.priority);
}

function getRoleLoads(runs: readonly Run[], people: ReadonlyMap<string, string>) {
  const loads = new Map<string, { key: string; name: string; kind: "agent" | "human"; count: number }>();
  for (const run of runs) {
    for (const role of run.state.definition.roles) {
      const key = `${role.kind}:${role.key}:${role.name}`;
      const identities = role.memberIds.length ? role.memberIds : [""];
      for (const id of identities) {
        const rowKey = `${key}:${id}`;
        if (!loads.has(rowKey)) loads.set(rowKey, { key: rowKey, name: people.get(id) ?? (identities.length === 1 ? role.name : `${role.name} ${identities.indexOf(id) + 1}`), kind: role.kind, count: 0 });
      }
      for (const graph of run.state.definition.steps.filter((step) => step.roleKey === role.key)) {
        const node = getCurrent(run, graph.key);
        if (!node || node.step.status !== "running" || run.inspection.blockers.some((blocker) => blocker.stepKey === graph.key)) continue;
        const attempt = currentAttempt(node.step);
        if (!attempt?.actorId || attempt.status !== "open") continue;
        const rowKey = `${key}:${attempt.actorId}`;
        const existing = loads.get(rowKey);
        if (existing) existing.count += 1;
        else loads.set(rowKey, { key: rowKey, name: people.get(attempt.actorId) ?? role.name, kind: attempt.actorKind === "executor" ? "agent" : "human", count: 1 });
      }
    }
  }
  return [...loads.values()].sort((a, b) => Number(a.kind === "agent") - Number(b.kind === "agent"));
}

export function SmartTeamWorkbench({ projectId, mayManage, teamId, teams, runs, now, people = [], hasMore = false, nextHref }: SmartTeamWorkbenchProps) {
  const router = useRouter();
  const metricId = useId();
  const base = `/projects/${encodeURIComponent(projectId)}/smart-teams`;
  const activeTeam = teams.find((team) => team.id === teamId) ?? teams[0];
  const selected = activeTeam ? runs.filter((run) => run.definitionId === activeTeam.id).sort((a, b) => b.task.priority - a.task.priority) : [];
  const nameMap = new Map(people.map(({ id, name }) => [id, name]));
  const dateText = date(now);
  const dayOfSnapshot = day(now);
  const visible = selected.filter(({ inspection }) => inspection.status !== "accepted");
  const blocked = selected.filter(({ inspection }) => inspection.status === "blocked");
  const gates = selected.flatMap((run) => [...new Set(run.ownGateKeys)].flatMap((key) => {
    if (!run.inspection.pendingGateKeys.includes(key)) return [];
    const gate = getCurrent(run, key);
    return gate?.step.status === "waiting_gate" && gate.definition.kind === "gate" ? [gate] : [];
  }));
  const otherPending = selected.reduce((total, run) => total + new Set(run.inspection.pendingGateKeys).size, 0);
  const agentNodes = collectAgentNodes(selected);
  const running = agentNodes.filter(({ state }) => state === "running").length;
  const queued = selected.reduce((total, run) => total + new Set(run.inspection.queuedStepKeys).size, 0);
  const updated = selected.flatMap((run) => run.state.events.map((event, index) => ({ run, event, index })))
    .filter(({ event }) => Number.isFinite(timestamp(event.at)))
    .sort((a, b) => timestamp(b.event.at) - timestamp(a.event.at) || b.index - a.index);
  const completedToday = dayOfSnapshot ? selected.filter((run) => run.inspection.status === "accepted" && run.state.events.some((event) =>
    event.type === "gate_approved" && day(event.at) === dayOfSnapshot && run.state.definition.steps.some(({ key, finalAcceptance }) => key === event.stepKey && finalAcceptance))).length : undefined;
  const loads = getRoleLoads(selected, nameMap);
  const detail = (run: Run) => `${base}?view=detail&run=${encodeURIComponent(run.id)}`;
  const flow = (run: Run) => `${base}?view=flow&run=${encodeURIComponent(run.id)}`;
  const teamLink = (view: string) => `${base}?view=${view}&team=${encodeURIComponent(activeTeam?.id ?? "")}`;
  const next = nextHref?.startsWith(`${base}?`) ? nextHref : undefined;
  const queueTimes = agentNodes.filter(({ state }) => state === "queued").map(latestQueued);
  const nowMs = timestamp(now);
  const averageWait = !queueTimes.length ? "暂无排队" : Number.isFinite(nowMs) && queueTimes.every((at) => Number.isFinite(timestamp(at)) && timestamp(at) <= nowMs)
    ? `${Math.round(queueTimes.reduce((sum, at) => sum + (nowMs - timestamp(at)), 0) / queueTimes.length / 60000)} 分钟`
    : "未上报";
  const kpis = [
    { label: "在途任务", value: visible.length, icon: "任", tone: styles.blue },
    { label: "待我审批", value: gates.length, icon: "审", tone: styles.amber },
    { label: "阻塞任务", value: blocked.length, icon: "阻", tone: styles.red },
    { label: "今日成本", value: "未上报", icon: "本", tone: styles.green },
  ];

  return <section className={styles.screen} aria-label="智能团队工作台" data-smart-team-page="07">
    <header className={styles.top}>
      <div><div className={styles.crumb}>HumanThread · 团队工作台</div><h1>{activeTeam ? `${activeTeam.name} · 今天的活` : "团队工作台"}<small>人看进度与阻塞，智能体看任务与产出</small></h1></div>
      {activeTeam && <div className={styles.actions}>
        <span className={`${styles.chip} ${blocked.length ? styles.red : styles.green}`}>{blocked.length ? `${blocked.length} 个任务阻塞` : "可见任务无阻塞"}</span>
        {dateText && <span className={styles.chip}>{dateText}</span>}
        <select aria-label="切换团队" className={`${linkClass} ${styles.selector}`} value={activeTeam.id} onChange={(event) => {
          const target = event.currentTarget.value;
          if (target !== activeTeam.id && teams.some((team) => team.id === target)) router.push(`${base}?view=workbench&team=${encodeURIComponent(target)}`);
        }}>{teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}</select>
      </div>}
    </header>
    {!activeTeam ? <div className={`${styles.card} ${styles.emptyProject}`}>
      <h2>当前项目没有智能团队</h2><p>从行业模板了解可用流程，再按项目权限建立团队。</p>
      <Link className={`${linkClass} ${styles.primary}`} href={`${base}?view=templates`}>浏览行业模板</Link>
    </div> : <>
      <section className={styles.kpis} aria-label="可见运行统计">{kpis.map(({ label, value, icon, tone }) =>
        <div key={label} className={`${styles.card} ${styles.kpiCard}`}><span className={`${styles.kpiIcon} ${tone}`} aria-hidden="true">{icon}</span><div className={styles.kpi}><b>{value}</b><span>{label}</span></div></div>)}</section>
      <div className={styles.columns}>
        <section className={`${styles.card} ${styles.panel}`} aria-label="我的待办">
          <header className={styles.panelHeader}><b>我的待办</b><small>按优先级</small></header>
          <div className={styles.list}>
            {!gates.length && <p className={styles.empty}>当前没有待我审批的任务。</p>}
            {gates.map(({ run, step, definition }) => <div className={styles.todo} key={`${run.id}:${step.key}`}>
              <span className={styles.todoMark} aria-hidden="true"/>
              <div className={styles.grow}><b>{definition.finalAcceptance ? "验收" : "审批"}：{run.task.title}</b>
                <span>{definition.name} · {run.task.shortId ?? "待人工确认"}{currentAttempt(step)?.openedAt ? ` · ${time(currentAttempt(step)?.openedAt)}` : ""}</span>
                <div className={styles.row}><Link className={`${linkClass} ${styles.primary}`} href={detail(run)}>{definition.finalAcceptance ? "去验收" : "去审批"}</Link><Link className={linkClass} href={detail(run)}>看证据</Link></div>
              </div>
            </div>)}
            {blocked.length > 0 && <div className={styles.subhead}>可见任务阻塞</div>}
            {blocked.map((run) => <div className={styles.todo} key={run.id}>
              <span className={`${styles.todoMark} ${styles.blockedMark}`} aria-hidden="true" />
              <div className={styles.grow}><b>阻塞：{run.task.title}</b>
                <span>{run.inspection.blockers.map((blocker) => `${stepName(run, blocker.stepKey)}：${blockerLabels[blocker.code]}${blocker.reason ? `（${blocker.reason}）` : ""}`).join("；") || "等待处理"}</span>
                <div className={styles.row}><Link className={linkClass} href={flow(run)}>去处理</Link></div>
              </div>
            </div>)}
          </div>
          <div className={styles.panelFooter}><span>审批范围：当前用户</span><b>{gates.length} 项</b></div>
          <div className={styles.panelFooter}><span>{hasMore ? "仅统计当前批可见运行" : "仅统计已载入的可见运行"}</span><b>{selected.length} 个</b></div>
        </section>
        <section className={`${styles.card} ${styles.panel}`} aria-label="智能体正在做什么">
          <header className={styles.panelHeader}><b>智能体正在做什么</b><small>可见节点 · {running} 运行</small></header>
          <div className={styles.runGrid}>
            {!agentNodes.length && <p className={styles.empty}>当前没有运行或排队的智能体节点</p>}
            {agentNodes.map((node) => {
              const { run, step, definition, state } = node;
              const attempt = currentAttempt(step);
              const actor = attempt?.actorId ? nameMap.get(attempt.actorId) : undefined;
              const label = actor ?? definition.name;
              const activityAt = state === "running" ? attempt?.openedAt : latestQueued(node);
              return <article key={`${run.id}:${step.key}`} className={styles.runCard}>
                <header className={styles.runHead}><span className={`${styles.avatar} ${styles.agentAvatar}`} aria-hidden="true">{label[0]}</span>
                  <div className={styles.grow}><b>{label}</b><span>{run.task.title} · {definition.name}</span></div><i className={`${styles.dot} ${state === "running" ? styles.dotRun : ""}`} aria-hidden="true" /></header>
                <div className={styles.runMeta}><span>{state === "running" ? "执行中" : "排队中"}</span>{activityAt && Number.isFinite(timestamp(activityAt))
                  ? <time dateTime={activityAt}>{state === "running" ? "开始于" : "排队于"} {time(activityAt).slice(0, 5)}</time>
                  : <span>{state === "running" ? "开始时间未上报" : "入队时间未上报"}</span>}</div>
                <div className={`${styles.track} ${state === "running" ? styles.indeterminate : ""}`} aria-hidden="true" />
                <div className={styles.runMeta}><span>第 {step.round} 轮 · 第 {step.attempt} 次尝试</span><Link href={flow(run)}>查看流转</Link></div>
                <div className={styles.runMeta}><span>{attempt?.inputs.length ? `绑定 ${attempt.inputs.length} 项前置证据` : "进度比例未上报"}</span></div>
              </article>;
            })}
          </div>
          <div className={styles.log} aria-label="运行事件"><header className={styles.logHead}><b>运行事件</b><small>{dateText ? `${dateText.split(" ")[0]} · UTC+8` : "UTC+8"}</small></header>
            {updated.length ? <ul>{updated.map(({ run, event, index }) => <li key={`${run.id}:${index}`}>
              <time dateTime={event.at}>{time(event.at)}</time><Link href={flow(run)}>{run.task.shortId ?? run.task.title}</Link><span>{stepName(run, event.stepKey) ?? "任务"} · {eventLabels[event.type]}</span>
            </li>)}</ul> : <p className={styles.empty}>当前没有运行事件。</p>}
          </div>
          <div className={`${styles.panelFooter} ${styles.badges}`}>
            {completedToday !== undefined && <span className={styles.green}>今日验收 {completedToday}</span>}
            <span className={styles.amber}>待人工决策 {otherPending}</span><span>阻塞任务 {blocked.length}</span>
            {hasMore && (next ? <Link href={next}>下一批运行</Link> : <small>还有更多运行</small>)}
          </div>
        </section>
        <section className={`${styles.card} ${styles.panel}`} aria-label="团队负载">
          <header className={styles.panelHeader}><b>团队负载</b><small>{activeTeam.version > 0 ? `团队版本 v${activeTeam.version}` : "未发布"}</small></header>
          <div className={`${styles.list} ${styles.loadBody}`}>
            <div className={styles.statLine}><span>已绑定成员</span><b>{activeTeam.humanCount} 人 · {activeTeam.agentCount} 智能体</b></div>
            <div className={styles.subhead}>运行中工序数</div>
            <p className={styles.metricHint}>计数仅限本批可见运行，不代表容量占比。</p>
            {loads.length ? <ul className={styles.loads}>{loads.map((entry) => <li key={entry.key}>
              <span className={`${styles.avatar} ${entry.kind === "agent" ? styles.agentAvatar : ""}`} aria-hidden="true">{entry.name[0]}</span>
              <span className={styles.loadName}>{entry.name}</span><small>{entry.count} 项</small>
            </li>)}</ul> : <p className={styles.empty}>没有可统计的运行绑定。</p>}
            <div className={styles.divider} />
            <div className={styles.statLine}><span>可见排队节点</span><b>{queued} 个</b></div>
            <div className={styles.statLine}><span>排队智能体平均已等待</span><b>{averageWait}</b></div>
            <div className={styles.statLine}><span>并发上限</span><b>未上报</b></div>
            <div className={styles.statLine}><span>今日预算</span><b>未上报</b></div>
            <div className={styles.divider} />
            <section aria-labelledby={`${metricId}-cost`}>
              <h2 id={`${metricId}-cost`} className={styles.subhead}>今日成本分布</h2>
              {["模型调用", "工具 / 沙箱", "其他运行成本"].map((label) => <div className={styles.statLine} key={label}><span>{label}</span><b>未上报</b></div>)}
            </section>
            <div className={styles.divider} />
            <section aria-labelledby={`${metricId}-trend`}>
              <h2 id={`${metricId}-trend`} className={styles.subhead}>近 7 天并发使用</h2>
              <p className={styles.trendEmpty}>暂无并发历史数据</p>
            </section>
          </div>
          <footer className={styles.loadFooter}>
            {activeTeam.version > 0 && <Link href={teamLink("dispatch")} className={linkClass}>派发任务</Link>}
            <Link className={linkClass} href={teamLink("designer")}>团队设计</Link>
            {mayManage && <Link className={linkClass} href={teamLink("members")}>＋ 添加团队成员</Link>}
          </footer>
        </section>
      </div>
    </>}
  </section>;
}
