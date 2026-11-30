"use client";

import type { SmartTeamRun, SmartTeamRunEvidenceRef, SmartTeamRunInspection, SmartTeamRunStep, SmartTeamStepAttempt } from "@humanthread/orchestration-core";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import styles from "./smart-team-flow.module.css";

export interface SmartTeamFlowProps {
  projectId: string;
  runId: string;
  task: { id: string; shortId: string | null; title: string; createdAt: string };
  state: SmartTeamRun;
  inspection: SmartTeamRunInspection;
  mayOperate: boolean;
  assigneeName?: string;
  people?: readonly { id: string; name: string }[];
  /** Optional server clock snapshot; fixtures use this to reproduce the same time scale. */
  now?: string;
}

type StepDefinition = SmartTeamRun["definition"]["steps"][number];
type Role = SmartTeamRun["definition"]["roles"][number];
type LaneKind = "human" | "agent" | "platform";
type Lane = { key: string; title: string; hint: string; icon: string; kind: LaneKind; steps: { definition: StepDefinition; state?: SmartTeamRunStep }[] };
type Action = { type: "pause" | "resume" } | { type: "retry_step"; stepKey: string; round: number; attempt: number } |
  { type: "reassign_step"; stepKey: string; round: number; attempt: number; assigneeId: string; reason: string };
type Plot = { key: string; stepKey: string; label: string; stepName?: string; detail: string; from: number; until: number; type: "bar" | "gate" | "marker"; status: string; track: number; callout?: "before" | "after" };

// 720px minimum chart minus the 132px role column. Reserve room at this
// narrowest width; at wider widths the layout keeps the same time scale.
const minimumTimelinePixels = 588;
const asTimelinePercent = (pixels: number) => pixels * 100 / minimumTimelinePixels;
const compactTitle = (name: string) => {
  const characters = [...name];
  return characters.length > 6 ? `${characters.slice(0, 5).join("")}…` : name;
};

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const tickCount = 7;
const intervals = [minute, 5 * minute, 10 * minute, 15 * minute, 30 * minute, hour, 2 * hour, 3 * hour, 4 * hour, 5 * hour, 6 * hour, 8 * hour, 12 * hour, day, 2 * day, 3 * day, 7 * day, 14 * day, 30 * day];
const shanghai = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const stateLabel: Record<SmartTeamRunInspection["status"], string> = {
  running: "进行中", awaiting_gate: "待人工门禁", awaiting_acceptance: "待人工验收", blocked: "已阻塞", pausing: "暂停中", paused: "已暂停", rework: "返工中", accepted: "已验收",
};
const message: Record<SmartTeamRunInspection["blockers"][number]["code"], string> = {
  step_failed: "工序运行失败", executor_not_configured: "执行器尚未配置", missing_approver: "没有可用的审批人", missing_human_assignee: "暂未分配可用的项目成员",
};
const attemptLabel: Record<SmartTeamStepAttempt["status"], string> = {
  open: "进行中", succeeded: "已完成", failed: "失败", stopped: "已暂停", returned: "已退回", invalidated: "已失效",
};
const laneStyle: Record<string, { icon: string; hint: string }> = {
  product: { icon: "P", hint: "PRD / 验收标准" }, architect: { icon: "A", hint: "方案 / 接口 / 风险" },
  developer: { icon: "C", hint: "开发 / 自测" }, tester: { icon: "T", hint: "自动化 / 报告" }, reviewer: { icon: "R", hint: "独立复核" },
};
const friendlyStep: Record<string, { name?: string; description?: string; mark?: string }> = {
  "dev-c1": { name: "重试与监控", description: "重试 / 监控" }, "dev-c2": { name: "降级开关", description: "降级开关" },
  "approve-prd": { mark: "确认" }, "approve-design": { mark: "评审" }, "test-integration": { name: "集成" },
};
const evidenceGroups = [
  { label: "PRD 与验收清单", codes: ["prd", "acceptance-checklist"] },
  { label: "代码变更", codes: ["retry-change", "fallback-change"] },
  { label: "测试报告", codes: ["test-report", "rollback-test"] },
  { label: "监控告警证据", codes: ["monitoring-evidence"] },
];

const parseTime = (value: string | undefined) => {
  const result = value === undefined ? NaN : Date.parse(value);
  return Number.isFinite(result) ? result : undefined;
};
const formatTime = (time: number) => shanghai.format(time).slice(5);
const duration = (ms: number) => {
  const count = Math.max(0, Math.floor(ms / minute));
  const d = Math.floor(count / (24 * 60));
  const h = Math.floor(count / 60) % 24;
  const m = count % 60;
  return [d ? `${d} 天` : "", h ? `${h} 小时` : "", (!d && m) ? `${m} 分钟` : ""].filter(Boolean).join(" ") || (ms > 0 ? "不足 1 分钟" : "—");
};
const token = ({ key, round, attempt }: SmartTeamRunStep) => ({ stepKey: key, round, attempt });
const newCommandId = () => `flow-${globalThis.crypto.randomUUID()}`;

function buildLanes(state: SmartTeamRun, assigneeName: string | undefined, people: NonNullable<SmartTeamFlowProps["people"]>) {
  const roles = new Map<string, Role>(state.definition.roles.map((role) => [role.key, role]));
  const steps = new Map(state.steps.map((step) => [step.key, step]));
  const names = new Map(people.map(({ id, name }) => [id, name]));
  const lanes = new Map<string, Lane>();
  const agentRoleSteps = new Map<string, number>();
  for (const def of state.definition.steps) if (def.kind === "agent" && def.roleKey) agentRoleSteps.set(def.roleKey, (agentRoleSteps.get(def.roleKey) ?? 0) + 1);
  for (const def of state.definition.steps) {
    const step = steps.get(def.key);
    const role = def.roleKey ? roles.get(def.roleKey) : undefined;
    const human = def.kind === "human" || def.kind === "gate" || Boolean(step?.assigneeId);
    const platform = !human && (def.kind === "platform" || def.kind === "handoff");
    const actor = step?.assigneeId ? names.get(step.assigneeId) : undefined;
    const sameRoleAgents = def.roleKey && (agentRoleSteps.get(def.roleKey) ?? 0) > 1;
    const split = !human && !platform && sameRoleAgents;
    const actualName = (step?.attempts ?? []).toReversed().map(({ actorId }) => actorId ? names.get(actorId) : undefined).find(Boolean);
    const suffix = split ? friendlyStep[def.key] : undefined;
    const owner = role?.key === "owner" || role?.name === "负责人";
    const title = actor || (platform ? "平台" : human ? ((owner ? assigneeName : undefined) || actualName || role?.name || "项目成员") :
      (actualName || (split ? def.name.replace(/ ([A-Z]\d+)$/, " · $1") : role?.name) || def.name));
    const key = step?.assigneeId ? `assignee:${step.assigneeId}` : platform ? "platform" : split ? `step:${def.key}` : `${human ? "human" : "agent"}:${role?.key ?? def.key}`;
    const old = lanes.get(key);
    const node = { definition: def, ...(step && { state: step }) };
    if (old) old.steps.push(node);
    else lanes.set(key, { key, title, hint: platform ? "测试集成 / 发布交接" : suffix?.description || (human ? (actor ? "人工接管" : role?.name || "人") : role && laneStyle[role.key]?.hint || def.name),
      icon: platform ? "平" : (!human && role && laneStyle[role.key]?.icon || title[0] || "·"), kind: platform ? "platform" : human ? "human" : "agent", steps: [node] });
  }
  const ranked = { human: 0, agent: 1, platform: 2 };
  return [...lanes.values()].sort((a, b) => ranked[a.kind] - ranked[b.kind]);
}

function axis(state: SmartTeamRun, createdAt: string, observableNow: number | undefined, isAccepted: boolean) {
  const known = [parseTime(createdAt), ...state.events.map(({ at }) => parseTime(at)),
    ...state.steps.flatMap(({ attempts }) => attempts.flatMap(({ openedAt, finishedAt }) => [parseTime(openedAt), parseTime(finishedAt)]))].filter((value): value is number => value !== undefined);
  const first = known.length ? Math.min(...known) : undefined;
  if (first === undefined) return null;
  const last = Math.max(...known);
  const observed = isAccepted ? last : Math.max(last, observableNow ?? last);
  // Align to a clock boundary, then select one duration for the entire timeline; never place planned steps on the real time axis.
  const start = Math.floor(first / (observed - first > 4 * hour ? hour : minute)) * (observed - first > 4 * hour ? hour : minute);
  const minInterval = (observed - start + Math.min(hour, Math.max(minute, (observed - start) / 18))) / tickCount;
  const interval = intervals.find((candidate) => candidate >= minInterval) ?? Math.ceil(minInterval / day) * day;
  const width = interval * tickCount;
  return { start, last, observed, width, ticks: Array.from({ length: tickCount }, (_, n) => start + n * interval), pct: (time: number) => Math.max(0, Math.min(100, (time - start) / width * 100)) };
}

function buildPlots(lane: Lane, state: SmartTeamRun, timeline: NonNullable<ReturnType<typeof axis>>): Plot[] {
  const raw: Omit<Plot, "track">[] = [];
  for (const { definition: def, state: step } of lane.steps) {
    if (!step) continue;
    for (const attempt of step.attempts) {
      const start = parseTime(attempt.openedAt), finish = parseTime(attempt.finishedAt);
      if (start === undefined) continue;
      const current = attempt.round === step.round && attempt.attempt === step.attempt;
      const invalid = attempt.invalidatedByRound !== undefined || attempt.status === "invalidated";
      const gate = def.kind === "gate";
      const status = invalid ? "invalidated" : attempt.status === "open" ? (current ? step.status : "stopped") : attempt.status;
      const localized = current && step.status === "waiting_gate" ? "待人工门禁" : attemptLabel[invalid ? "invalidated" : attempt.status];
      const from = gate ? finish ?? start : start;
      const until = gate ? from : Math.max(start, finish ?? (current && step.status === "running" ? timeline.observed : start));
      const label = gate ? (attempt.status === "open" ? (def.finalAcceptance ? "待验" : "待审") : friendlyStep[def.key]?.mark || def.name.slice(0, 2)) :
        `${friendlyStep[def.key]?.name || def.name}${(def.kind === "agent" && attempt.status !== "open" || attempt.status === "failed" || invalid) ? ` · ${localized}` : ""}`;
      raw.push({ key: `${def.key}:${attempt.round}:${attempt.attempt}`, stepKey: def.key, label, stepName: def.name,
        detail: `${def.name} · ${localized} · 第 ${attempt.round} 轮 / 第 ${attempt.attempt} 次 · ${formatTime(start)}${finish !== undefined ? ` → ${formatTime(finish)}` : ""}${attempt.reason ? ` · ${attempt.reason}` : ""}`,
        from, until, type: gate ? "gate" : "bar", status });
    }
    if ((step.status === "queued" || step.status === "recorded") && !step.attempts.some((a) => a.round === step.round && a.attempt === step.attempt)) {
      const event = state.events.findLast((item) => item.stepKey === def.key && item.round === step.round && item.attempt === step.attempt && item.type === (step.status === "queued" ? "step_queued" : "handoff_recorded"));
      const from = parseTime(event?.at);
      if (from !== undefined) raw.push({ key: `${def.key}:${step.round}:${step.attempt}:point`, stepKey: def.key,
        label: step.status === "queued" ? "待执行" : "已交接", detail: `${def.name} · ${step.status === "queued" ? "待执行" : "已记录交接，不自动部署"} · ${formatTime(from)}`,
        from, until: from, type: "marker", status: step.status });
    }
  }
  const trackEnds: number[] = [];
  const padded = raw.map((entry) => {
    const start = timeline.pct(entry.from), end = timeline.pct(entry.until);
    const name = entry.stepName ?? entry.label;
    const callout: Plot["callout"] = entry.type === "bar" && end - start < asTimelinePercent(Math.min(110, 16 + [...name].length * 11))
      ? end + asTimelinePercent(84) > 100 ? "before" : "after" : undefined;
    const plot: Omit<Plot, "track"> = { ...entry, ...(callout && { callout, label: compactTitle(name) }) };
    const occupiedStart = start - asTimelinePercent(entry.type === "gate" ? 20 : callout === "before" ? 84 : 0);
    const occupiedEnd = end + asTimelinePercent(entry.type === "gate" ? 20 : entry.type === "marker" ? 48 : callout === "after" ? 84 : 5);
    return { plot, occupiedStart, occupiedEnd };
  });
  return padded.sort((a, b) => a.occupiedStart - b.occupiedStart).map(({ plot, occupiedStart, occupiedEnd }) => {
    const openTrack = trackEnds.findIndex((end) => end < occupiedStart);
    const track = openTrack < 0 ? trackEnds.length : openTrack;
    trackEnds[track] = occupiedEnd;
    return { ...plot, track };
  });
}

function summaries(state: SmartTeamRun) {
  const artifacts = new Map<string, SmartTeamRunEvidenceRef>();
  for (const step of state.steps) {
    const current = step.attempts.findLast((item) => item.round === step.round && item.attempt === step.attempt);
    if (step.status === "succeeded" && current?.status === "succeeded" && current.invalidatedByRound === undefined) {
      for (const artifact of current.outputs) artifacts.set(artifact.key, artifact);
    }
  }
  const selected = new Set(evidenceGroups.flatMap(({ codes }) => codes));
  const reports = evidenceGroups.flatMap(({ label, codes }) => {
    const refs = codes.flatMap((key) => artifacts.get(key) ?? []);
    return refs.length ? [{ label, refs }] : [];
  });
  if (reports.length < 4) {
    const definitions = new Map(state.definition.steps.map((step) => [step.key, step]));
    const extra = [...artifacts.values()].filter(({ key }) => !selected.has(key));
    const grouped = new Map<string, SmartTeamRunEvidenceRef[]>();
    for (const ref of extra) {
      const label = definitions.get(ref.producerStepKey)?.name ?? "其他证据";
      grouped.set(label, [...(grouped.get(label) ?? []), ref]);
    }
    for (const [label, refs] of grouped) if (reports.length < 4) reports.push({ label, refs });
  }
  return { reports, count: artifacts.size };
}

function ReassignDialog({ name, people, busy, close, confirm, failure }: { name: string; people: NonNullable<SmartTeamFlowProps["people"]>; busy: boolean; close: () => void;
  confirm: (id: string, reason: string) => void; failure: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [person, setPerson] = useState("");
  const [reason, setReason] = useState("");
  useEffect(() => {
    const target = dialog.current;
    if (target && !target.open) {
      if (typeof target.showModal === "function") target.showModal();
      else target.setAttribute("open", "");
    }
  }, []);
  const valid = !busy && people.some(({ id }) => id === person) && Boolean(reason.trim());
  return <dialog ref={dialog} className={styles.dialog} aria-label={`改派失败节点 · ${name}`} onCancel={(event) => { event.preventDefault(); if (!busy) close(); }}>
    <h2>改派失败节点 · {name}</h2>
    <form onSubmit={(event) => { event.preventDefault(); if (valid) confirm(person, reason.trim()); }}>
      <label>项目成员<select required value={person} onChange={(event) => setPerson(event.target.value)} disabled={busy}>
        <option value="">请选择项目成员</option>{people.map(({ id, name: memberName }) => <option key={id} value={id}>{memberName}</option>)}
      </select></label>
      <label>改派原因<textarea required rows={3} maxLength={2000} value={reason} onChange={(event) => setReason(event.target.value)} disabled={busy} /></label>
      {failure && <div className={styles.error} role="alert">{failure}</div>}
      <div className={styles.actions}><button className={styles.button} type="button" disabled={busy} onClick={close}>取消</button><button className={`${styles.button} ${styles.primary}`} type="submit" disabled={!valid}>确认改派</button></div>
    </form>
  </dialog>;
}

export function SmartTeamFlow({ projectId, runId, task, state, inspection, mayOperate, assigneeName, people = [], now }: SmartTeamFlowProps) {
  const router = useRouter();
  const detail = `/projects/${encodeURIComponent(projectId)}/smart-teams?view=detail&run=${encodeURIComponent(runId)}`;
  const [observed, setObserved] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [sentRevision, setSentRevision] = useState<number>();
  const [error, setError] = useState("");
  const [reassign, setReassign] = useState<SmartTeamRunStep>();
  const lock = useRef(false);
  const pending = useRef<{ signature: string; commandId: string } | null>(null);
  useEffect(() => {
    if (now !== undefined || inspection.status === "accepted") return;
    const update = () => setObserved(Date.now());
    const first = window.setTimeout(update, 0);
    const timer = window.setInterval(update, minute);
    return () => { window.clearTimeout(first); window.clearInterval(timer); };
  }, [now, inspection.status]);

  const readOnly = !mayOperate || busy || sentRevision === state.revision;
  const stepByKey = new Map(state.steps.map((step) => [step.key, step]));
  const names = new Map(state.definition.steps.map((step) => [step.key, step.name]));
  const timeline = axis(state, task.createdAt, parseTime(now) ?? observed, inspection.status === "accepted");
  const lanes = buildLanes(state, assigneeName, people);
  const { reports, count } = summaries(state);
  const failed = inspection.blockers;
  const approve = inspection.status === "awaiting_acceptance";
  const review = state.steps.some((step) => step.key === "independent-review" && step.status === "succeeded");
  const nextNames = [...inspection.pendingGateKeys, ...inspection.queuedStepKeys].map((key) => names.get(key) || key);
  const currentNames = state.steps.filter((step) => step.status === "running" || step.status === "waiting_gate").map(({ key }) => names.get(key) || key);
  const returns = state.events.filter(({ type }) => type === "gate_returned" || type === "rework_requested");
  const interventions = state.events.filter(({ type }) => type === "gate_approved" || type === "step_reassigned");
  const joins = state.definition.steps.filter(({ dependsOn }) => dependsOn.length > 1);
  const joined = joins.find(({ key }) => stepByKey.get(key)?.status === "succeeded");
  const handoff = state.events.some(({ type }) => type === "handoff_recorded");

  async function send(action: Action) {
    if (lock.current || readOnly) return;
    lock.current = true;
    setBusy(true);
    setError("");
    const signature = JSON.stringify([runId, state.revision, action]);
    try {
      const commandId = pending.current?.signature === signature ? pending.current.commandId : newCommandId();
      pending.current = { signature, commandId };
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/smart-team-runs/${encodeURIComponent(runId)}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...action, commandId, expectedRevision: state.revision }),
      });
      const body: unknown = await response.json().catch(() => null);
      const data = body && typeof body === "object" ? body as { ok?: boolean; error?: unknown } : null;
      if (!response.ok || data?.ok !== true) {
        if (response.status >= 400 && response.status < 500) pending.current = null;
        setError(typeof data?.error === "string" ? data.error : "操作结果未确认，请重试同一操作。");
        return;
      }
      pending.current = null;
      setSentRevision(state.revision);
      setReassign(undefined);
      router.refresh();
    } catch {
      setError("操作结果未确认，请重试同一操作。");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return <section className={styles.screen} data-smart-team-page="06" aria-label="任务流转">
    <header className={styles.top}>
      <div><div className={styles.crumb}>HumanThread · 任务流转</div><h1>{task.title}{task.shortId && ` · ${task.shortId}`}<small>{stateLabel[inspection.status]}{approve && review ? " · 独立评审已通过" : ""}</small></h1></div>
      <div className={styles.actions}>
        <span className={`${styles.chip} ${failed.length ? styles.warning : styles.ok}`}>{failed.length ? `${failed.length} 项阻塞` : "无阻塞"}</span>
        {assigneeName && <span className={styles.chip}>负责人 {assigneeName}</span>}
        {mayOperate && inspection.status !== "accepted" && <button type="button" className={styles.button} disabled={readOnly || state.phase === "pausing"}
          onClick={() => void send({ type: state.phase === "paused" ? "resume" : "pause" })}>{state.phase === "pausing" ? "暂停中…" : state.phase === "paused" ? "恢复" : "暂停"}</button>}
        <Link href={detail} className={`${styles.button} ${styles.primary}`}>{approve ? "去验收" : "查看详情"}</Link>
      </div>
    </header>
    {!reassign && error && <div className={styles.error} role="alert">{error}</div>}
    <div className={`${styles.card} ${styles.board}`}>
      <div className={styles.boardHeader}>
        <div className={styles.legend}><b>流转甘特</b><span className={styles.chip}>人</span><span className={`${styles.chip} ${styles.agentChip}`}>智能体</span><span className={styles.chip}>平台</span><span className={`${styles.chip} ${styles.warning}`}>人工门禁</span></div>
        <span className={styles.muted}>实际时间（UTC+8） · 失败节点可重试，返工按依赖重验</span>
      </div>
      <div className={styles.timelineScroll} tabIndex={0} aria-label="可水平滚动的实际时间轴">
        {timeline && lanes.length ? <div className={styles.chart} aria-label="工序甘特图">
          <div className={styles.axis}><div>角色 / 时间</div><div className={styles.ticks}>{timeline.ticks.map((value) => <time key={value} data-timeline-tick dateTime={new Date(value).toISOString()}>{formatTime(value)}</time>)}</div></div>
          {lanes.map((lane, index) => {
            const plots = buildPlots(lane, state, timeline);
            const height = Math.max(56, (Math.max(0, ...plots.map(({ track }) => track)) + 1) * 30 + 16);
            return <div key={lane.key} className={styles.lane} style={{ minHeight: height }}>
              <div className={styles.who}><span className={`${styles.avatar} ${styles[lane.kind]}`} aria-hidden="true">{lane.icon}</span><div><b>{lane.title}</b><small>{lane.hint}</small></div></div>
              <div className={styles.track}>
                <div className={styles.grid} aria-hidden="true">{timeline.ticks.map((value) => <i key={value} />)}</div>
                {plots.map((plot) => {
                  const left = timeline.pct(plot.from), width = Math.max(0, timeline.pct(plot.until) - left);
                  const plotStyle = { left: `${left}%`, ...(plot.type === "bar" && { width: `${width}%` }), "--track-offset": `${plot.track * 30}px` } as CSSProperties;
                  return <Link key={plot.key} className={`${styles[plot.type]} ${styles[lane.kind]}`} href={detail} data-flow-step={plot.stepKey} data-status={plot.status}
                    title={plot.detail} aria-label={plot.detail} style={plotStyle} data-short-label={plot.callout}>
                      <span {...(plot.callout && { "data-flow-short-label": "" })}>{plot.label}</span>
                    </Link>;
                })}
                {inspection.status !== "accepted" && (observed !== undefined || parseTime(now) !== undefined) &&
                  <div className={styles.now} style={{ left: `${timeline.pct(timeline.observed)}%` }} aria-hidden="true">{index === 0 && <b>现在</b>}</div>}
              </div>
            </div>;
          })}
        </div> : <div className={styles.empty}>暂无可绘制的实际工序时间</div>}
      </div>
      <div className={styles.rules}>
        <div><b>并行规则</b> <span>{joins.length ? "依赖分支及所需产物齐全后才汇合" : "工序按前置依赖推进"}</span></div>
        <div><b>回退规则</b> <span>只退回受影响工序，下游结论重新校验</span></div>
        <div><b>接管规则</b> <span>有权限可暂停任务，失败节点可重试／改派</span></div>
      </div>
      {failed.length > 0 && <ul className={styles.blockers} aria-label="阻塞节点">{failed.map((item) => {
        const step = stepByKey.get(item.stepKey);
        const actionable = mayOperate && state.phase === "active" && step?.status === "failed";
        return <li key={`${item.stepKey}:${item.code}`}><div><b>{names.get(item.stepKey) || item.stepKey}</b><span>{item.reason || message[item.code]}</span></div>
          {actionable && <div className={styles.actions}><button type="button" className={styles.button} disabled={readOnly} onClick={() => void send({ type: "retry_step", ...token(step) })}>重试</button>
            <button type="button" className={styles.button} disabled={readOnly || !people.length} onClick={() => { setError(""); setReassign(step); }}>改派</button></div>}
        </li>;
      })}</ul>}
      <div className={styles.summary}>
        <div><span>当前节点</span><b>{currentNames.length ? currentNames.join(" · ") : stateLabel[inspection.status]}</b></div>
        <div><span>下一步</span><b>{approve ? "验收 · 发布独立授权" : nextNames.length ? nextNames.join(" · ") : "—"}</b></div>
        <div><span>证据</span><Link href={detail}>{count ? `${count} 项已记录 · 查看证据` : "尚无有效产物"}</Link></div>
        <div><span>用时 / 成本</span><b>{timeline ? duration(timeline.observed - (parseTime(task.createdAt) ?? timeline.start)) : "—"} · 未记录成本</b></div>
      </div>
      <div className={styles.evidence} aria-label="证据摘要">{reports.length ? reports.map(({ label, refs }) => {
        const versions = [...new Set(refs.map(({ version }) => version))], environments = [...new Set(refs.map(({ environment }) => environment))];
        return <Link href={detail} key={label}><span>{label}</span><b>{refs.length} 项 · {versions.join(" / ")} · {environments.join(" / ")}</b></Link>;
      }) : <div className={styles.noEvidence}>工序产物留档后将在此显示，失效历史可在任务详情查看。</div>}</div>
    </div>
    <div className={styles.footer}>
      <div className={styles.card}><span>回退记录</span><b>{returns.length ? `已回退 ${returns.length} 次${returns.at(-1)?.reason ? ` · ${returns.at(-1)?.reason}` : ""}` : "无回退"}</b></div>
      <div className={styles.card}><span>人工介入</span><b>{interventions.length ? `${interventions.length} 次 · ${[...new Set(interventions.map(({ stepKey }) => stepKey ? names.get(stepKey) ?? stepKey : "人工接管"))].join(" · ")}` : "暂无人工处理"}</b></div>
      <div className={styles.card}><span>并行交付</span><b>{joined ? `${joined.dependsOn.length} 条分支 · ${joined.inputs.length} 项产物` : joins.length ? "等待全部前置工序" : "未配置并行工序"}</b></div>
      <div className={styles.card}><span>发布状态</span><b>{handoff ? "已交接（不自动部署）" : "未交接（验收不触发部署）"}</b></div>
    </div>
    {reassign && <ReassignDialog name={names.get(reassign.key) ?? reassign.key} people={people} busy={busy} failure={error}
      close={() => { setError(""); setReassign(undefined); }} confirm={(assigneeId, reason) => void send({ type: "reassign_step", ...token(reassign), assigneeId, reason })} />}
  </section>;
}
