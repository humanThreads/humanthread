"use client";

import type { SmartTeamRun, SmartTeamRunCommand, SmartTeamRunEvent, SmartTeamRunEvidenceRef, SmartTeamRunInspection, SmartTeamRunStep } from "@humanthread/orchestration-core";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useRef, useState, type ReactNode } from "react";
import styles from "./smart-team-run-detail.module.css";

export interface SmartTeamRunDetailProps {
  projectId: string;
  runId: string;
  task: { id: string; shortId: string | null; title: string; createdAt: string; dueAt?: string; priority?: number; budgetCents?: number };
  state: SmartTeamRun;
  inspection: SmartTeamRunInspection;
  eligibleGateKeys: readonly string[];
  manualSteps?: ReactNode;
  acceptanceCriteria?: readonly string[];
  assigneeName?: string;
}

type Step = SmartTeamRun["definition"]["steps"][number];
type GateCommand = Extract<SmartTeamRunCommand, { type: "decide_gate" }>;
const labels: Record<SmartTeamRunInspection["status"], string> = {
  running: "进行中", awaiting_gate: "等待人工门禁", awaiting_acceptance: "待人工验收", blocked: "已阻塞",
  pausing: "暂停中", paused: "已暂停", rework: "返工中", accepted: "已验收",
};
const eventLabels: Record<SmartTeamRunEvent["type"], string> = {
  step_queued: "已排队", step_started: "开始执行", step_succeeded: "已完成", step_failed: "执行失败",
  step_retried: "已重试", step_reassigned: "已改派", step_stopped: "已停止", step_invalidated: "原结果已失效",
  gate_opened: "待审批", gate_approved: "审核通过", gate_returned: "退回修改", rework_requested: "发起返工",
  pause_requested: "请求暂停", paused: "已暂停", resumed: "已恢复", handoff_recorded: "已记录发布交接",
};
const preferredEventTypes = new Set<SmartTeamRunEvent["type"]>(["step_succeeded", "step_failed", "gate_approved", "gate_returned", "handoff_recorded", "rework_requested", "paused", "resumed"]);
const evidenceNames: Readonly<Record<string, string>> = {
  requirements: "需求澄清记录", prd: "需求文档 PRD", "acceptance-checklist": "验收清单", "approved-prd": "已确认 PRD",
  "technical-design": "技术方案", "rollback-plan": "回滚方案", "approved-design": "已批技术方案",
  "retry-change": "支付重试代码变更", "monitoring-evidence": "监控与告警验证", "fallback-change": "降级开关代码变更",
  "test-build": "隔离集成构建", "test-report": "测试报告", "rollback-test": "回滚验证", "independent-review-verdict": "独立评审结论",
};
const shanghai = "Asia/Shanghai";
const dateFormatter = new Intl.DateTimeFormat("en-CA", { timeZone: shanghai, month: "2-digit", day: "2-digit" });
const timeFormatter = new Intl.DateTimeFormat("en-GB", { timeZone: shanghai, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

function shortDate(value: string | undefined, clock = false) {
  if (!value) return "—";
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf())) return "—";
  const parts = dateFormatter.formatToParts(date);
  const key = `${parts.find((part) => part.type === "month")?.value}-${parts.find((part) => part.type === "day")?.value}`;
  return clock ? `${key} ${timeFormatter.format(date)}` : key;
}

function money(value: number) {
  return `¥${(value / 100).toLocaleString("zh-CN", { minimumFractionDigits: value % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
}

function currentAttempt(item: SmartTeamRunStep | undefined) {
  return item?.attempts.findLast((entry) => entry.round === item.round && entry.attempt === item.attempt && entry.invalidatedByRound === undefined);
}

function priorKeys(key: string, graph: ReadonlyMap<string, Step>) {
  const seen = new Set([key]);
  const queue = [...(graph.get(key)?.dependsOn ?? [])];
  for (const item of queue) {
    if (seen.has(item)) continue;
    seen.add(item);
    queue.push(...(graph.get(item)?.dependsOn ?? []));
  }
  seen.delete(key);
  return seen;
}

function uuid() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const saasStages = [
  { label: "需求澄清", keys: ["clarify"] }, { label: "PRD 确认", keys: ["prd", "approve-prd"] },
  { label: "技术方案", keys: ["design", "approve-design"] }, { label: "开发（并行）", keys: ["dev-c1", "dev-c2"] },
  { label: "集成与测试", keys: ["test-integration", "automated-test"] }, { label: "独立评审", keys: ["independent-review"] },
  { label: "人工验收", keys: ["acceptance"] }, { label: "发布交接", keys: ["release-handoff"] },
];
const saasEdges = [[], ["clarify"], ["prd"], ["approve-prd"], ["design"], ["approve-design"], ["approve-design"],
  ["dev-c1", "dev-c2"], ["test-integration"], ["automated-test"], ["independent-review"], ["acceptance"]];

function stageList(steps: SmartTeamRun["definition"]["steps"], graph: ReadonlyMap<string, Step>, index: ReadonlyMap<string, SmartTeamRunStep>) {
  const expectedKeys = saasStages.flatMap((stage) => stage.keys);
  const matchesSaas = steps.length === expectedKeys.length && expectedKeys.every((key, i) => {
    const step = graph.get(key);
    return step && JSON.stringify([...step.dependsOn].sort()) === JSON.stringify(saasEdges[i]);
  });
  const stages = matchesSaas ? saasStages : steps.map((step) => ({ label: step.name, keys: [step.key] }));
  const active = new Set<SmartTeamRunStep["status"]>(["queued", "running", "waiting_gate", "failed", "stopped"]);
  return stages.map(({ label, keys }) => {
    const items = keys.map((key) => index.get(key));
    const done = items.every((step) => step?.status === "succeeded" || step?.status === "recorded");
    const now = !done && items.some((step) => step && active.has(step.status));
    return { label, keys, done, now };
  });
}

function evidenceKey(evidence: SmartTeamRunEvidenceRef) {
  return JSON.stringify([evidence.producerStepKey, evidence.key, evidence.artifactId, evidence.producerRound, evidence.producerAttempt]);
}
const artifactGroupDefaults = [
  { id: "prd", title: "需求与验收清单", glyph: "PRD", keys: ["requirements", "prd", "acceptance-checklist", "approved-prd", "technical-design", "rollback-plan", "approved-design"] },
  { id: "code", title: "代码变更与集成构建", glyph: "CODE", keys: ["retry-change", "fallback-change", "test-build"] },
  { id: "test", title: "测试与独立评审", glyph: "TEST", keys: ["test-report", "rollback-test", "independent-review-verdict"] },
  { id: "monitor", title: "监控与告警验证", glyph: "IMG", keys: ["monitoring-evidence"] },
];

function groupArtifacts(items: SmartTeamRunEvidenceRef[]) {
  return [...artifactGroupDefaults.map((group) => ({ ...group, items: items.filter((item) => group.keys.includes(item.key)) })),
    ...items.filter((item) => !artifactGroupDefaults.some((group) => group.keys.includes(item.key))).map((item) => ({
      id: evidenceKey(item), title: evidenceNames[item.key] ?? item.key, glyph: "FILE", items: [item],
    }))].filter((group) => group.items.length);
}

function elapsedTime(createdAt: string, events: SmartTeamRunEvent[]) {
  const start = Date.parse(createdAt);
  const latest = events.reduce((value, event) => Math.max(value, event.at && Number.isFinite(Date.parse(event.at)) ? Date.parse(event.at) : 0), 0);
  if (!Number.isFinite(start) || latest < start) return "—";
  const minutes = Math.floor((latest - start) / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes % 1440 / 60);
  return [days ? `${days} 天` : "", hours ? `${hours} 小时` : "", !days && minutes % 60 ? `${minutes % 60} 分钟` : ""].filter(Boolean).join(" ") || "不到 1 分钟";
}

function tone(type: Step["kind"] | undefined) {
  return type === "agent" ? "agent" : type === "platform" || type === "handoff" || type === undefined ? "neutral" : "human";
}

export function SmartTeamRunDetail(props: SmartTeamRunDetailProps) {
  return <RunDetail key={JSON.stringify([props.runId, props.state.revision])} {...props} />;
}

function RunDetail({ projectId, runId, task, state, inspection, eligibleGateKeys, assigneeName, manualSteps, acceptanceCriteria = [] }: SmartTeamRunDetailProps) {
  const router = useRouter();
  const acceptanceId = useId();
  const graph = new Map(state.definition.steps.map((step) => [step.key, step]));
  const index = new Map(state.steps.map((step) => [step.key, step]));
  const stages = stageList(state.definition.steps, graph, index);
  const statuses = inspection.pendingGateKeys.flatMap((key) => {
    const step = index.get(key);
    const definition = graph.get(key);
    const attempt = currentAttempt(step);
    if (!step || definition?.kind !== "gate" || step.status !== "waiting_gate" || attempt?.status !== "open") return [];
    return [{ key, step, definition, attempt, allowed: state.phase === "active" && eligibleGateKeys.includes(key) }];
  });
  const initialGate = statuses.find((entry) => entry.allowed && entry.definition.finalAcceptance) ?? statuses.find((entry) => entry.allowed) ?? statuses[0];
  const [selectedGate, setSelectedGate] = useState(initialGate?.key ?? "");
  const [returning, setReturning] = useState(false);
  const [returnTo, setReturnTo] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [finished, setFinished] = useState(false);
  const [message, setMessage] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [expandedArtifact, setExpandedArtifact] = useState("");
  const [showAllAcceptanceCriteria, setShowAllAcceptanceCriteria] = useState(false);
  const [showProofVersions, setShowProofVersions] = useState(false);
  const criteriaId = useId();
  const proofId = useId();
  const clippedCriteria = acceptanceCriteria.slice(0, 3).map((item) => {
    const chars = [...item.replace(/\s+/gu, " ")];
    return chars.length <= 52 ? chars.join("") : `${chars.slice(0, 52).join("")}…`;
  });
  const hasCriteriaDetails = acceptanceCriteria.length > clippedCriteria.length || clippedCriteria.some((item, i) => item !== acceptanceCriteria[i]);
  const lock = useRef(false);
  const lastRequest = useRef<{ payloadFingerprint: string; commandId: string } | null>(null);
  const gate = statuses.find((entry) => entry.key === selectedGate) ?? initialGate;
  const ancestors = gate ? priorKeys(gate.key, graph) : new Set<string>();
  const returnChoices = state.definition.steps.filter((step) => ancestors.has(step.key) && step.kind !== "handoff");
  const allowedReturn = returnChoices.some((step) => step.key === returnTo) && !!reason.trim();
  const approvedText = gate?.definition.finalAcceptance ? "通过验收" : "通过门禁";
  const currentEvidence = state.steps.flatMap((step) => step.status === "succeeded" ? currentAttempt(step)?.outputs ?? [] : []);
  const artifacts = groupArtifacts(currentEvidence);
  const activeEvents = state.events.flatMap((event, position) => preferredEventTypes.has(event.type) ? [{ event, position }] : []);
  const groupedEvents = new Map<string, { event: SmartTeamRunEvent; position: number }>();
  for (const entry of activeEvents) {
    const key = entry.event.stepKey;
    const stage = key ? stages.find((item) => item.keys.includes(key)) : undefined;
    const group = stage?.keys[0] ?? key;
    if (group) groupedEvents.set(group, entry);
    else groupedEvents.set(`event-${entry.position}`, entry);
  }
  const brief = [...groupedEvents.values()].sort((a, b) => a.position - b.position).slice(-6);
  const visibleEvents = showAll || brief.length === 0 ? state.events.map((event, position) => ({ event, position })) : brief;
  const path = `/projects/${encodeURIComponent(projectId)}/smart-teams`;
  const decisions = state.events.filter((event) => event.type === "gate_approved" || event.type === "gate_returned").length;
  const passedReview = index.get("independent-review")?.status === "succeeded";
  const headerChips = [
    task.priority === undefined || !Number.isInteger(task.priority) || task.priority < 0 || task.priority > 3 ? "" : `P${3 - task.priority}`,
    assigneeName ? `负责人 ${assigneeName}` : "", task.dueAt ? `截止 ${shortDate(task.dueAt)}` : "",
    task.budgetCents === undefined ? "" : `预算 ${money(task.budgetCents)}`,
  ].filter(Boolean);

  function switchGate(key: string) {
    setSelectedGate(key);
    setShowProofVersions(false);
    setReturning(false);
    setReason("");
    setReturnTo("");
    setMessage("");
  }

  async function submit(decision: "approve" | "return") {
    if (!gate?.allowed || lock.current || finished || (decision === "return" && !allowedReturn)) return;
    const base = { type: "decide_gate" as const, expectedRevision: state.revision, stepKey: gate.key,
      round: gate.step.round, attempt: gate.step.attempt, reviewedEvidence: gate.attempt.inputs };
    const action = decision === "approve" ? { ...base, decision, outputs: [] } : { ...base, decision, returnTo, reason: reason.trim() };
    const payloadFingerprint = JSON.stringify(action);
    const commandId = lastRequest.current?.payloadFingerprint === payloadFingerprint ? lastRequest.current.commandId : uuid();
    const body: GateCommand = { ...action, commandId };
    lastRequest.current = { payloadFingerprint, commandId };
    lock.current = true;
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/smart-team-runs/${encodeURIComponent(runId)}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      const data = await response.json() as { ok?: boolean; error?: string } | null;
      if (!response.ok || data?.ok !== true) {
        setMessage(typeof data?.error === "string" && data.error.trim() ? data.error.trim().slice(0, 300) : "未确认门禁操作结果，请核对后重试。");
        return;
      }
      setFinished(true);
      router.refresh();
    } catch {
      setMessage("未收到门禁结果，请用相同内容重试。");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  function exportEvidence() {
    const contents = JSON.stringify({ task: task.shortId ?? task.id, runId, workflowVersion: state.version, currentEvidence }, null, 2);
    const url = URL.createObjectURL(new Blob([contents], { type: "application/json;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "smart-team-evidence.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return <section className={styles.screen} aria-label="智能团队任务详情" data-smart-team-page="08">
    <header className={styles.top}>
      <div><div className={styles.crumb}>HumanThread / 任务 / {task.shortId ?? "智能团队"}</div>
        <h1>{task.title}{headerChips.length > 0 && <small>{headerChips.join(" · ")}</small>}</h1></div>
      <div className={styles.actions}>
        <span className={styles.chip} data-tone={inspection.status === "accepted" ? "ok" : inspection.status.startsWith("awaiting_") ? "warn" : "neutral"}>
          {gate?.allowed && inspection.status === "awaiting_acceptance" ? "待你验收" : labels[inspection.status]}</span>
        {passedReview && <span className={styles.chip} data-tone="ok">评审通过</span>}
        <Link className={`${styles.button} dashboard-smart-team-detail-link`} href={`${path}?view=flow&run=${encodeURIComponent(runId)}`}>查看流转</Link>
        {gate && <a href={`#${acceptanceId}`} className={`${styles.button} ${styles.primary} dashboard-smart-team-detail-link`}>{gate.definition.finalAcceptance ? "查看待验收" : "查看待审批"}</a>}
      </div>
    </header>
    <nav className={`${styles.card} ${styles.progress}`} aria-label="流程进度"><ol>
      {stages.map((stage, i) => <li key={stage.keys.join(":")} data-done={stage.done} data-current={stage.now}>
        <span className={styles.progressIcon} aria-hidden="true">{stage.done ? "✓" : i + 1}</span><span>{stage.label}</span>
        <span className={styles.srOnly}>（{stage.done ? "已完成" : stage.now ? "当前工序" : "未开始"}）</span>
      </li>)}
    </ol></nav>
    <div className={styles.columns}>
      <section className={`${styles.card} ${styles.timeline}`} aria-label="过程与证据">
        <header className={styles.cardHeader}><b>过程与证据</b><small>每次状态变化都可追溯</small></header>
        <ol className={styles.events}>
          {visibleEvents.map(({ event, position }) => {
            const definition = event.stepKey ? graph.get(event.stepKey) : undefined;
            const eventStep = event.stepKey ? index.get(event.stepKey) : undefined;
            const attempt = eventStep?.attempts.find((item) => item.round === event.round && item.attempt === event.attempt);
            const role = definition?.roleKey ? state.definition.roles.find((item) => item.key === definition.roleKey) : undefined;
            const sources = event.type === "step_succeeded" || event.type === "gate_approved" ? attempt?.outputs ?? [] : [];
            const old = attempt?.invalidatedByRound !== undefined;
            const target = event.returnTo && (graph.get(event.returnTo)?.name ?? event.returnTo);
            return <li className={styles.event} key={position}>
              <span className={styles.marker} aria-hidden="true"><span data-tone={tone(definition?.kind)}>{role?.name.slice(0, 1) ?? "系"}</span></span>
              <div className={styles.eventBody}><div className={styles.eventHeadline}><b>{definition ? `${definition.name} · ${eventLabels[event.type]}` : eventLabels[event.type]}</b>
                {event.at && <time dateTime={event.at}>{shortDate(event.at, true)}</time>}</div>
                {(event.round !== undefined || event.reason || target || old) && <div className={styles.eventMeta}>
                  {[role?.name, event.round === undefined ? "" : `第 ${event.round} 轮`, event.attempt === undefined ? "" : `第 ${event.attempt} 次尝试`, target ? `退回到 ${target}` : "", event.reason, old ? "历史版本，已失效" : ""].filter(Boolean).join(" · ")}
                </div>}
                {sources.length > 0 && <div className={styles.pills}>{sources.map((item) => <span key={evidenceKey(item)} className={styles.chip} data-tone="neutral">已关联：{evidenceNames[item.key] ?? item.key}</span>)}</div>}
              </div>
            </li>;
          })}
          {visibleEvents.length === 0 && <li className={styles.empty}>尚无运行事件。</li>}
        </ol>
        <footer className={styles.timelineFoot}><button type="button" className={`${styles.micro} dashboard-smart-team-detail-button`} disabled={state.events.length <= brief.length || brief.length === 0}
          aria-pressed={showAll} onClick={() => setShowAll((value) => !value)}>{showAll ? "显示事件摘要" : "查看全部事件"}</button>
          <button className={`${styles.micro} dashboard-smart-team-detail-button`} type="button" disabled={!currentEvidence.length} onClick={exportEvidence}>导出证据清单</button>
          <small>共 {state.events.length} 条事件 · {currentEvidence.length} 个有效产物</small>
        </footer>
      </section>
      <div className={styles.side}>
        {manualSteps}
        <section className={`${styles.card} ${styles.deliverables}`} aria-label="交付物">
          <header className={styles.cardHeader}><b>交付物</b><small>{artifacts.length} 组 · {currentEvidence.length} 个有效产物</small></header>
          <div className={styles.files}>
            {artifacts.map((group) => <div key={group.id} className={styles.fileBlock}>
              <button className={`${styles.file} dashboard-smart-team-detail-button`} type="button" aria-expanded={expandedArtifact === group.id}
                onClick={() => setExpandedArtifact((current) => current === group.id ? "" : group.id)}>
                <span className={styles.glyph} data-group={group.id} aria-hidden="true">{group.glyph}</span>
                <span className={styles.fileBody}><b>{group.title}</b><small>{group.items.length === 1 ? `${group.items[0]!.version} · ${group.items[0]!.environment}` : `${group.items.length} 项 · ${group.items[group.items.length - 1]!.version}`}</small></span>
                <span className={styles.badge}>{expandedArtifact === group.id ? "收起" : "查看"}</span>
              </button>
              {expandedArtifact === group.id && <ul className={styles.artifactMetadata}>{group.items.map((item) => <li key={evidenceKey(item)}>
                <b>{evidenceNames[item.key] ?? item.key}</b><span>{item.artifactId} · {item.version} · {item.environment}</span><small>第 {item.producerRound} 轮 · 第 {item.producerAttempt} 次 · {shortDate(item.recordedAt, true)}</small>
                {/^st_proof_[a-f0-9]{32}$/.test(item.artifactId) && <a href={`/api/task-attachments/${item.artifactId}`} download>下载证据快照（未扫描）</a>}
              </li>)}</ul>}
            </div>)}
            {!artifacts.length && <p className={styles.empty}>当前没有有效交付证据。</p>}
          </div>
        </section>
        <section className={`${styles.card} ${styles.acceptance}`} id={acceptanceId} aria-label={gate && !gate.definition.finalAcceptance ? "人工门禁" : "验收"}>
          <header className={styles.cardHeader}><b>{gate && !gate.definition.finalAcceptance ? "人工门禁" : "验收"}</b>
            {gate && <span className={styles.badge} data-tone="warn">{gate.allowed ? "需要你决定" : "待审批"}</span>}
            {!gate && inspection.status === "accepted" && <span className={styles.badge} data-tone="ok">已验收</span>}
          </header>
          <div className={styles.acceptanceBody}>
            {(!gate || gate.definition.finalAcceptance) && <section className={styles.businessCriteria} aria-label="业务验收标准">
                <div className={styles.criteriaHeader}><b>业务验收标准</b><small>来自任务描述 · 不代表达标</small></div>
                {acceptanceCriteria.length ? <><ol id={criteriaId}>{(showAllAcceptanceCriteria ? acceptanceCriteria : clippedCriteria).map((item, i) => <li key={`${i}:${item}`}>{item}</li>)}</ol>
                  {hasCriteriaDetails && <button type="button" className={styles.micro} aria-controls={criteriaId} aria-expanded={showAllAcceptanceCriteria} onClick={() => setShowAllAcceptanceCriteria((value) => !value)}>{showAllAcceptanceCriteria ? "收起标准" : `查看全部 ${acceptanceCriteria.length} 条标准`}</button>}</>
                  : <p className={styles.muted}>未能从任务描述辨认完整业务验收标准。请按原文核对；此处不以附件名称或证据反推标准。 <Link href={`/tasks/${encodeURIComponent(task.id)}`}>查看任务原文</Link></p>}
              </section>}
            {gate ? <>
              {statuses.length > 1 && <label className={styles.field}>选择待审门禁<select value={gate.key} disabled={busy || finished}
                onChange={(event) => switchGate(event.target.value)}>{statuses.map((item) => <option key={item.key} value={item.key}>{item.definition.name}</option>)}</select></label>}

              <section className={styles.proofFacts} aria-label="本次已附证据">
                <div className={styles.criteriaHeader}><b>本次已附证据 · {gate.attempt.inputs.length} 项</b>
                  {gate.attempt.inputs.length > 0 && <button type="button" className={styles.micro} aria-expanded={showProofVersions} aria-controls={proofId}
                    onClick={() => setShowProofVersions((value) => !value)}>{showProofVersions ? "收起证据版本" : "查看证据版本"}</button>}
                </div>
                <p>附上证据不代表测试或验收通过。</p>
                <div id={proofId} hidden={!showProofVersions}>
                  {showProofVersions && <ul aria-label="本轮证据版本">{gate.attempt.inputs.map((item) => <li key={evidenceKey(item)}>
                    <span>{evidenceNames[item.key] ?? item.key}</span><small>{item.version} · {item.environment} · 第 {item.producerRound} 轮/第 {item.producerAttempt} 次</small>
                    {/^st_proof_[a-f0-9]{32}$/.test(item.artifactId) && <a href={`/api/task-attachments/${item.artifactId}`} download>下载证据快照（未扫描）</a>}
                  </li>)}</ul>}
                </div>
              </section>
              {finished ? <p className={styles.muted} role="status">决定已记录，正在刷新任务。</p> : gate.allowed ? <div className={styles.form}>
                {returning ? <>
                  <label className={styles.field}>退回到前序工序<select value={returnTo} required disabled={busy} onChange={(event) => setReturnTo(event.target.value)}>
                    <option value="">请选择工序</option>{returnChoices.map((step) => <option value={step.key} key={step.key}>{step.name}</option>)}
                  </select></label>
                  <label className={styles.field}>退回理由<textarea value={reason} required maxLength={2000} disabled={busy} placeholder="说明需要修改的内容" onChange={(event) => setReason(event.target.value)} /></label>
                  <div className={styles.formActions}>
                    <button className={`${styles.button} ${styles.primary} dashboard-smart-team-detail-button`} type="button" disabled={busy || !allowedReturn} onClick={() => void submit("return")}>{busy ? "提交中…" : "确认退回"}</button>
                    <button className={`${styles.button} dashboard-smart-team-detail-button`} type="button" disabled={busy} onClick={() => { setReturning(false); setMessage(""); }}>取消退回</button>
                  </div>
                </> : <>
                  <b>核对本次证据</b><div className={styles.decisionHint}>仅记录当前门禁决定及证据版本，不执行部署。</div>
                  <div className={styles.formActions}>
                    <button className={`${styles.button} ${styles.primary} dashboard-smart-team-detail-button`} type="button" disabled={busy} onClick={() => void submit("approve")}>{busy ? "提交中…" : approvedText}</button>
                    <button className={`${styles.button} dashboard-smart-team-detail-button`} type="button" disabled={busy || returnChoices.length === 0}
                      onClick={() => { setReturning(true); setMessage(""); }}>退回修改</button>
                  </div>
                </>}
              </div> : <p className={styles.muted}>{state.phase === "active" ? "当前账号没有此门禁的审批权限。" : "任务暂停期间无法审批。"}</p>}
            </> : <p className={styles.empty}>{inspection.status === "accepted" ? "最终验收已完成，独立发布状态不随验收改变。" : "目前没有待处理的人工门禁。"}</p>}
            {message && <div className={styles.error} role="alert">{message}</div>}
            <p className={styles.releaseNote}>验收不部署。发布状态：未接入，发布需独立授权。</p>
          </div>
        </section>
      </div>
    </div>
    <footer className={styles.metrics}>
      <div className={styles.card}><small>用时（至最近事件）</small><b>{elapsedTime(task.createdAt, state.events)}</b></div>
      <div className={styles.card}><small>成本</small><span>{task.budgetCents === undefined ? "未记录成本及预算" : `未记录成本 / 预算 ${money(task.budgetCents)}`}</span></div>
      <div className={styles.card}><small>人工介入</small><span>{decisions} 次门禁决定{gate ? " · 待人工处理" : ""}</span></div>
      <div className={styles.card}><small>关联</small><span>团队版本 v{state.version} · 第 {state.round} 轮</span></div>
    </footer>
  </section>;
}
