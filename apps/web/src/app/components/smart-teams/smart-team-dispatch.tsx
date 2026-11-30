"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import styles from "./smart-team-dispatch.module.css";

export interface SmartTeamDispatchDraft {
  teamId: string;
  milestoneId: string;
  title: string;
  objective: string;
  scope: string;
  acceptanceCriteria: string;
  priority: number;
  /** Optional decimal amount in yuan, converted to integer cents on submit. */
  budget: string;
  /** Optional calendar date; the server resolves the end of that day. */
  dueAt: string;
}

export interface SmartTeamDispatchProps {
  projectId: string;
  projectName: string;
  teams: readonly { id: string; name: string; version: number; ready: boolean; roleNames?: readonly string[];
    workflowPreview?: readonly { name: string; kind: "human" | "agent" | "gate" | "platform" | "handoff" }[] }[];
  milestones: readonly { id: string; name: string }[];
  initialTeamId?: string;
  mayDispatch: boolean;
  embedded?: boolean;
  /** Supply the logged-in user's stable, non-secret identifier to isolate drafts on shared browsers. */
  draftOwnerKey?: string;
  /** Visual/test fixture fallback. An existing browser draft always takes precedence. */
  initialDraft?: Partial<SmartTeamDispatchDraft>;
}

type DispatchRequest = {
  commandId: string; teamId: string; expectedTeamVersion: number; milestoneId: string;
  title: string; objective: string; scope: string[]; acceptanceCriteria: string[]; priority: number;
  budgetCents?: number; dueAt?: string;
};
type Intent = Omit<DispatchRequest, "commandId">;
type Sent = { request: DispatchRequest; uncertain: boolean };
type BrowserDraft = { draft: SmartTeamDispatchDraft; sent?: Sent };

const draftStrings = ["teamId", "milestoneId", "title", "objective", "scope", "acceptanceCriteria", "budget", "dueAt"] as const;
const priorities = [3, 2, 1, 0] as const;
const readNothing = () => null;
const initial = (teamId: string): SmartTeamDispatchDraft => ({
  teamId, milestoneId: "", title: "", objective: "", scope: "", acceptanceCriteria: "", priority: 1, budget: "", dueAt: "",
});
const rows = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
const isObject = (input: unknown): input is Record<string, unknown> => typeof input === "object" && input !== null;
const isStrings = (input: unknown) => Array.isArray(input) && input.every((item) => typeof item === "string");

function restore(raw: string | null): BrowserDraft | undefined {
  if (raw === null) return;
  try {
    const data: unknown = JSON.parse(raw);
    if (!isObject(data) || !isObject(data.draft)) return;
    const fields = data.draft;
    if (!draftStrings.every((key) => typeof fields[key] === "string") || !priorities.some((p) => p === fields.priority)) return;
    if (data.sent !== undefined) {
      if (!isObject(data.sent) || typeof data.sent.uncertain !== "boolean" || !isObject(data.sent.request)) return;
      const request = data.sent.request;
      if (!["commandId", "teamId", "milestoneId", "title", "objective"].every((key) => typeof request[key] === "string") ||
        !isStrings(request.scope) || !isStrings(request.acceptanceCriteria) || !priorities.some((p) => p === request.priority) ||
        typeof request.expectedTeamVersion !== "number" || !Number.isSafeInteger(request.expectedTeamVersion) || request.expectedTeamVersion < 1 ||
        (request.dueAt !== undefined && typeof request.dueAt !== "string") ||
        (request.budgetCents !== undefined && (typeof request.budgetCents !== "number" || !Number.isSafeInteger(request.budgetCents) || request.budgetCents < 0))) return;
    }
    return data as BrowserDraft;
  } catch { return; }
}

function parseBudget(raw: string) {
  const value = raw.trim();
  if (!value) return undefined;
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) return null;
  const [yuan, cents = ""] = value.split(".");
  const total = Number(yuan) * 100 + Number(cents.padEnd(2, "0"));
  return Number.isSafeInteger(total) ? total : null;
}

function payload(draft: SmartTeamDispatchDraft, version: number, budgetCents: number | undefined): Intent {
  return {
    teamId: draft.teamId, expectedTeamVersion: version, milestoneId: draft.milestoneId, title: draft.title.trim(),
    objective: draft.objective.trim(), scope: rows(draft.scope), acceptanceCriteria: rows(draft.acceptanceCriteria), priority: draft.priority,
    ...(budgetCents !== undefined && { budgetCents }), ...(draft.dueAt && { dueAt: draft.dueAt }),
  };
}

function matchesRequest(request: DispatchRequest, intent: Intent) {
  return JSON.stringify(request) === JSON.stringify({ commandId: request.commandId, ...intent });
}

// A module-level function kept separate from draft formatting: old browser contexts may not expose randomUUID.
function newCommandId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function SmartTeamDispatch(props: SmartTeamDispatchProps) {
  return <DispatchForm key={JSON.stringify([props.projectId, props.mayDispatch, props.draftOwnerKey])} {...props} />;
}

function DispatchForm({ projectId, projectName, teams, milestones, initialTeamId, mayDispatch, draftOwnerKey, initialDraft, embedded = false }: SmartTeamDispatchProps) {
  const router = useRouter();
  const project = encodeURIComponent(projectId);
  const hub = `/projects/${project}/smart-teams`;
  const key = `humanthread:smart-team-dispatch:v1:${project}${draftOwnerKey ? `:${encodeURIComponent(draftOwnerKey)}` : ""}`;
  const availableTeams = teams.filter(({ version }) => Number.isSafeInteger(version) && version >= 1);
  const fallbackTeamId = availableTeams.find(({ id }) => id === initialTeamId)?.id ?? availableTeams.find(({ ready }) => ready)?.id ?? availableTeams[0]?.id ?? "";
  const defaults = initial(fallbackTeamId);
  const snapshot = useCallback(() => {
    try { return mayDispatch ? window.localStorage.getItem(key) : null; }
    catch { return null; }
  }, [key, mayDispatch]);
  const subscribe = useCallback((listener: () => void) => {
    const storageChanged = (event: StorageEvent) => { if (event.key === key || event.key === null) listener(); };
    window.addEventListener("storage", storageChanged);
    return () => window.removeEventListener("storage", storageChanged);
  }, [key]);
  const raw = useSyncExternalStore(subscribe, snapshot, readNothing);
  const [local, setLocal] = useState<BrowserDraft | null>(null);
  const [saved, setSaved] = useState<boolean | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [startOver, setStartOver] = useState(false);
  const [editOpen, setEditOpen] = useState(true);
  const [expandedWorkflow, setExpandedWorkflow] = useState<string | null>(null);
  const [completed, setCompleted] = useState<{ href: string; title: string } | null>(null);
  const lock = useRef(false);
  const objectiveRef = useRef<HTMLTextAreaElement>(null);
  const record = local ?? restore(raw) ?? { draft: mayDispatch ? { ...defaults, ...initialDraft } : defaults };
  const { draft, sent } = record;
  const team = availableTeams.find(({ id }) => id === draft.teamId);
  const milestone = milestones.find(({ id }) => id === draft.milestoneId);
  const workflow = team?.workflowPreview ?? [];
  const workflowKey = team ? `${team.id}:${team.version}` : null;
  const showAllWorkflow = workflowKey !== null && expandedWorkflow === workflowKey;
  const scoped = rows(draft.scope);
  const criteria = rows(draft.acceptanceCriteria);
  const budget = parseBudget(draft.budget);
  const ready = !!team?.ready;
  const complete = !!(draft.title.trim() && draft.objective.trim() && scoped.length && criteria.length && milestone && budget !== null);
  const locked = !mayDispatch || submitting || completed !== null;
  const canSubmit = !locked && ready && complete && !sent?.uncertain;

  function remember(state: BrowserDraft | null) {
    setLocal(state ?? { draft: defaults });
    try {
      if (state) window.localStorage.setItem(key, JSON.stringify(state));
      else window.localStorage.removeItem(key);
      setSaved(state ? true : null);
    } catch { setSaved(false); }
  }

  function change<K extends keyof SmartTeamDispatchDraft>(field: K, value: SmartTeamDispatchDraft[K]) {
    if (locked || lock.current) return;
    if (!sent?.uncertain) setError("");
    remember({ ...record, draft: { ...draft, [field]: value } });
  }

  async function dispatch(replay: boolean) {
    if (lock.current || locked || (replay ? !sent?.uncertain : !canSubmit || !team)) return;
    let request: DispatchRequest;
    if (replay && sent) request = sent.request;
    else {
      if (!team || budget === null) return;
      const intent = payload(draft, team.version, budget);
      try {
        request = sent && matchesRequest(sent.request, intent) ? sent.request : { commandId: newCommandId(), ...intent };
      } catch {
        setError("无法生成安全的派发请求编号，请使用受支持的浏览器。");
        return;
      }
    }
    lock.current = true;
    setSubmitting(true);
    setError("");
    // Persist before sending. A browser refresh during POST must not discard an unresolved command.
    const pending = { draft, sent: { request, uncertain: true } };
    remember(pending);
    try {
      const response = await fetch(`/api/projects/${project}/smart-team-runs`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request), signal: AbortSignal.timeout(30_000),
      });
      const result: unknown = await response.json();
      if (response.ok && isObject(result) && result.ok === true && isObject(result.result) &&
        typeof result.result.id === "string" && result.result.id.trim() && typeof result.result.taskId === "string" && result.result.taskId.trim()) {
        const stillSame = budget !== null && matchesRequest(request, payload(draft, request.expectedTeamVersion, budget));
        remember(stillSame ? null : { draft });
        const href = `${hub}?view=flow&run=${encodeURIComponent(result.result.id)}`;
        setCompleted({ href, title: request.title });
        router.push(href);
        return;
      }
      const reason = isObject(result) && typeof result.error === "string" && result.error.trim() ? result.error.trim().slice(0, 240) : "服务器未确认派发成功。";
      const code = isObject(result) ? result.code : undefined;
      // Only an explicit preflight/business rejection of the first attempt permits a changed payload.
      // A retry can hit an expired session or a changed team after the first request actually succeeded.
      const explicit = !replay && [400, 401, 403, 404, 409, 422].includes(response.status) &&
        isObject(result) && result.ok === false && code !== "command_conflict" && code !== "idempotency_conflict";
      if (explicit) {
        remember({ draft, sent: { request, uncertain: false } });
        setError(reason);
      } else setError(`${reason} 派发结果未确认，请用同一次请求确认。`);
    } catch {
      setError("派发结果未确认：无法连接服务或响应不完整。请用同一次请求确认，不要重复创建。");
    } finally {
      setSubmitting(false);
      lock.current = false;
    }
  }

  return <section className={styles.screen} data-smart-team-page="05" data-embedded={embedded} aria-label="智能团队派发台">
    <header className={styles.top}>
      {embedded ? <span className={styles.muted}>填写目标、范围与验收标准，再交给团队</span> : <div><div className={styles.crumb}>HumanThread · 派发任务</div><h1>确认草案后派发<small>填写目标、范围与验收标准，再交给团队</small></h1></div>}
      <div className={styles.actions}>
        {mayDispatch && <span className={styles.chip} title="草案仅保存在当前浏览器，不会上传未确认的内容">{saved === false ? "草稿未保存到浏览器" : saved === true || raw ? "已保存至本浏览器" : "草稿自动保存到本浏览器"}</span>}
        <select className={styles.chip} aria-label="承接团队" value={team?.id ?? ""} disabled={locked || !availableTeams.length} onChange={(event) => change("teamId", event.target.value)}>
          {!team && <option value="">请选择团队</option>}
          {availableTeams.map((item) => <option key={item.id} value={item.id}>{item.name}{item.ready ? "" : "（未就绪）"}</option>)}
        </select>
        <Link className={styles.button} href={hub}>取消</Link>
      </div>
    </header>

    <div className={styles.columns}>
      <div className={styles.left}>
        <section className={styles.card} aria-labelledby="smart-team-dispatch-goal">
          <header className={styles.cardHeader}><h2 id="smart-team-dispatch-goal">① 说清楚要做什么</h2><span>手工填写、粘贴需求摘要</span></header>
          <div className={styles.entry}>
            <div className={styles.ask}>
              <input aria-label="任务标题" required maxLength={191} placeholder="任务标题，例如：优化支付失败重试" value={draft.title} disabled={locked} onChange={(event) => change("title", event.target.value)} />
              <textarea ref={objectiveRef} aria-label="任务目标" required maxLength={8000} placeholder="描述要实现的目标、现状和背景" value={draft.objective} disabled={locked} onChange={(event) => change("objective", event.target.value)} />
            </div>
            <div className={styles.auxiliary}><span className={styles.chip}>附件 · 未接入</span><span className={styles.chip}>文档自动检索 · 未接入</span><span className={styles.chip}>语音 · 未接入</span></div>
            <div className={styles.details}>
              <div className={styles.field}><span>项目</span><div className={styles.value}>{projectName}</div></div>
              <label className={styles.field}><span>里程碑</span>
                <select className={styles.value} required value={milestone?.id ?? ""} disabled={locked || !milestones.length} onChange={(event) => change("milestoneId", event.target.value)}>
                  <option value="">{milestones.length ? "选择里程碑" : "暂无可用里程碑"}</option>{milestones.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </label>
              <label className={styles.field}><span>截止日期</span><input className={styles.value} type="date" value={draft.dueAt} disabled={locked} onChange={(event) => change("dueAt", event.target.value)} /></label>
              <label className={styles.field}><span>优先级</span><select className={styles.value} value={draft.priority} disabled={locked} onChange={(event) => change("priority", Number(event.target.value))}>
                {priorities.map((priority) => <option key={priority} value={priority}>P{3 - priority}</option>)}
              </select></label>
              <div className={`${styles.field} ${styles.wide}`}><label htmlFor="smart-team-dispatch-budget">预算上限（元）</label><input className={styles.value} id="smart-team-dispatch-budget" inputMode="decimal" maxLength={18} value={draft.budget}
                placeholder="可选，最多两位小数" aria-invalid={budget === null} {...(budget === null && { "aria-describedby": "smart-team-dispatch-budget-error" })} disabled={locked} onChange={(event) => change("budget", event.target.value)} />
                {budget === null && <small id="smart-team-dispatch-budget-error" className={styles.negative}>请填写有效的非负金额，最多两位小数。</small>}
              </div>
              <div className={`${styles.field} ${styles.wide}`}><span>验收方式</span><div className={styles.value}>按团队发布版本的门禁执行</div></div>
            </div>
          </div>
        </section>

        <section className={`${styles.card} ${styles.fieldsCard}`} aria-labelledby="smart-team-dispatch-fields">
          <header className={styles.cardHeader}><h2 id="smart-team-dispatch-fields">{editOpen ? "范围与验收标准" : "草案核对"}</h2><div className={styles.actions}>
            <span>手填草案 · 不会自动补全</span><button type="button" className={styles.chip} disabled={locked} aria-expanded={editOpen}
              aria-controls="dispatch-edit-fields" onClick={() => setEditOpen((open) => !open)}>{editOpen ? "收起编辑" : "继续编辑"}</button>
          </div></header>
          {editOpen ? <div className={styles.editSections} id="dispatch-edit-fields">
            <label className={styles.field}><span>任务范围（每行一项）</span><textarea required className={styles.value} maxLength={8000} rows={4} placeholder="列出这次要完成的事项" value={draft.scope} disabled={locked} onChange={(event) => change("scope", event.target.value)} /></label>
            <label className={styles.field}><span>验收标准（每行一项）</span><textarea required className={styles.value} maxLength={8000} rows={4} placeholder="列出可以验证的验收条件" value={draft.acceptanceCriteria} disabled={locked} onChange={(event) => change("acceptanceCriteria", event.target.value)} /></label>
            <div className={styles.reference}><b>参考资料（可选）</b><p>请把相关资料的必要摘录粘贴到目标或验收标准。此处不自动检索，也不上传附件。</p></div>
          </div> : <dl className={styles.reviewRows} id="dispatch-edit-fields">
            <div><dt>目标</dt><dd>{draft.title.trim() ? "已填写任务标题" : "未填写任务标题"}</dd></div>
            <div><dt>任务范围</dt><dd>{scoped.length} 项</dd></div>
            <div><dt>验收标准</dt><dd>{criteria.length} 项</dd></div>
            <div><dt>承接团队</dt><dd>{team?.name ?? "未选择"}</dd></div>
            <div><dt>里程碑</dt><dd>{milestone?.name ?? "未选择"}</dd></div>
          </dl>}
        </section>

        <section className={styles.card} aria-labelledby="smart-team-dispatch-channel">
          <header className={styles.cardHeader}><h2 id="smart-team-dispatch-channel">派发方式</h2><span>当前仅支持 Web 表单</span></header>
          <div className={styles.channel}><ul><li aria-current="true">Web 表单</li><li>看板 · 未接入</li><li>定时 · 未接入</li><li>API / MCP · 本批未接入</li></ul></div>
        </section>
      </div>

      <section className={`${styles.card} ${styles.preview}`} aria-label="确认草案">
        <header className={styles.cardHeader}><h2>② 确认草案</h2><span className={`${styles.badge} ${complete ? styles.good : styles.warn}`}>{complete ? "草案已填写" : "待填写"}</span></header>
        <div className={styles.previewBody} role="region" aria-label="草案预览" tabIndex={embedded ? 0 : undefined}>
          <div><h3>目标</h3>{draft.title.trim() && <p><strong>{draft.title.trim()}</strong></p>}<p className={styles.preserved}>{draft.objective.trim() || "填写左侧目标后在此预览。"}</p></div>
          <div><h3>范围{scoped.length ? `（${scoped.length} 项）` : ""}</h3>{scoped.length ? <ul className={styles.scope}>{scoped.map((item, index) => <li key={index}>{item}</li>)}</ul> : <p className={styles.muted}>尚未填写</p>}</div>
          <div><h3>验收标准</h3>{criteria.length ? <ul className={styles.criteria}>{criteria.map((item, index) => <li key={index}>{item}</li>)}</ul> : <p className={styles.muted}>尚未填写</p>}</div>
          <div><h3>风险提示</h3><p className={styles.risk}>请确认交付物可逐项验证。验收与发布分开，派发不会部署。</p></div>
          <div><h3>团队角色</h3>{team?.roleNames?.length ? <ul className={styles.roles}>{team.roleNames.map((role, index) => <li className={styles.chip} key={index}>{role}</li>)}</ul> : <p className={styles.muted}>暂无角色资料</p>}</div>
          <div className={styles.cost}><div><h3>里程碑</h3><p>{milestone?.name ?? "尚未选择"}</p></div>
            <div><h3>成本上限</h3><p>{budget != null ? `¥${(budget / 100).toFixed(budget % 100 ? 2 : 0)}` : "未设置"}</p></div>
          </div>
          <div className={styles.sequence}><h3>派发后会发生什么</h3>
            {workflow.length ? <><ol>{(showAllWorkflow ? workflow : workflow.slice(0, 4)).map((step, index) => <li key={index}><b>{step.name}</b>
              {step.kind === "gate" ? " · 人工门禁" : step.kind === "handoff" ? " · 仅记录，不部署" : ""}</li>)}</ol>
              {workflow.length > 4 && <button type="button" className={styles.chip} aria-expanded={showAllWorkflow}
                onClick={() => setExpandedWorkflow(showAllWorkflow ? null : workflowKey)}>{showAllWorkflow ? "收起工序" : `展开全部 ${workflow.length} 道工序`}</button>}</>
              : <p className={styles.muted}>暂无已发布工序预览。派发按所选团队版本执行，验收不会部署。</p>}
          </div>
          {!mayDispatch && <p className={styles.notice} role="status">当前没有派发权限。</p>}
          {mayDispatch && !team && <p className={styles.notice} role="status">请选择已发布的团队；没有团队时，请先在设计器发布版本。</p>}
          {mayDispatch && team && !ready && <p className={styles.notice} role="status">执行器未就绪。请更换承接团队或检查团队配置，草案仍可编辑。</p>}
          {error && <div className={styles.error} role="alert">{error}</div>}
          {completed && <p className={styles.notice} role="status">「{completed.title}」已由服务器确认。<Link href={completed.href}>查看任务流转</Link></p>}
        </div>
        <div className={styles.teamBar}><b>{team ? `${team.name} · v${team.version}` : "尚未选择承接团队"}</b>{team && <span className={`${styles.badge} ${ready ? styles.good : styles.warn}`}>{ready ? "团队已就绪" : "未就绪"}</span>}</div>
        <ol className={styles.stepBar} aria-label="派发流程"><li>填写草案</li><li>核对内容</li><li>确认派发</li><li>查看任务流转</li></ol>
        {sent?.uncertain && !completed ? <div className={styles.pending}>
          <p>「{sent.request.title}」的派发结果未确认。重试时仍使用上次确认的内容。</p>
          {startOver ? <div className={styles.actions}>
            <span>上次请求可能已经成功。</span><button type="button" className={styles.button} disabled={locked} onClick={() => setStartOver(false)}>继续确认结果</button>
            <button type="button" className={styles.button} disabled={locked} onClick={() => { remember(null); setError(""); setStartOver(false); }}>仍然新建</button>
          </div> : <div className={styles.actions}>
            <button type="button" className={styles.button} disabled={locked} onClick={() => setStartOver(true)}>开始新草案</button>
            <button type="button" className={`${styles.button} ${styles.primary}`} disabled={locked} onClick={() => void dispatch(true)}>{submitting ? "正在确认…" : "确认上次派发结果"}</button>
          </div>}
        </div> : <div className={styles.footer} role="group" aria-label="确认派发">
          <button type="button" className={styles.button} disabled={locked} onClick={() => { setEditOpen(true); objectiveRef.current?.focus(); }}>改一改</button>
          <button type="button" className={`${styles.button} ${styles.primary}`} disabled={!canSubmit} onClick={() => void dispatch(false)}>{submitting ? "正在派发…" : team ? `派发给 ${team.name} →` : "请选择承接团队"}</button>
        </div>}
      </section>
    </div>
  </section>;
}
