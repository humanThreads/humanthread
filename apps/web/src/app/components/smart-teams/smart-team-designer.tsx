"use client";

import type { SmartTeamDefinition, SmartTeamDefinitionIssue, SmartTeamDraft, SmartTeamMemberOption, SmartTeamRole, SmartTeamStep, SmartTeamStepKind } from "@humanthread/orchestration-core";
import { useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { describeAgentReadiness, summarizeAgentReadiness } from "../../../lib/orchestration/smart-team-agent-readiness";
import styles from "./smart-team-designer.module.css";

type View = "designer" | "members";
type Selection = { type: "step" | "role" | "team"; key?: string };
type Glyph = "agent" | "human";
type Action = "save" | "preview" | "publish";
type MemberBinding = { role: SmartTeamRole; id: string; option: SmartTeamMemberOption | undefined };

export interface SmartTeamDesignerProps {
  projectId: string;
  projectName?: string;
  /** Space-level teams use /api/spaces/{spaceId}/smart-teams instead of a project route. */
  apiBase?: string;
  contextHref?: string;
  /** Full-height space page: suppress the outer shell card/padding. */
  embedded?: boolean;
  backHref?: string;
  headerAccessory?: ReactNode;
  team: SmartTeamDraft;
  options: SmartTeamMemberOption[];
  mayManage: boolean;
  initialView?: View;
}

const kindName: Record<SmartTeamStepKind, string> = { human: "人员", agent: "智能体", gate: "人工门禁", platform: "平台", handoff: "交接" };
const roleTypes = { human: "人类成员", agent: "智能体" } as const;
const roleGlyphs: Readonly<Record<string, string>> = { product: "P", architect: "A", developer: "C", tester: "T", reviewer: "R" };
const issueMessage: Record<SmartTeamDefinitionIssue["code"], string> = {
  invalid_name: "请填写有效团队名称", definition_too_large: "定义超出规模限制", empty_workflow: "请添加工序",
  invalid_role: "角色名称或标识无效", duplicate_role: "角色标识重复", invalid_step: "工序名称或证据标识无效", duplicate_step: "工序标识重复",
  duplicate_dependency: "前置依赖重复", unknown_dependency: "前置工序不存在", missing_input: "缺少上游证据", duplicate_output: "交付证据键重复",
  cycle: "工序依赖形成环路", disconnected: "存在未接入流程的工序", wrong_role_kind: "请选择与工序类型匹配的角色",
  unexpected_step_role: "该工序不应绑定角色", missing_approver: "请绑定项目审批人", missing_human_assignee: "请绑定可执行工序的项目成员",
  executor_not_configured: "没有就绪的智能体执行器；请到「成员与角色 → 添加智能体」绑定，或把该工序改为人员/平台工序", missing_final_acceptance: "请设置一个需要上游证据的最终人工验收门禁",
  invalid_handoff: "交接必须直接依赖最终验收且不可自动部署", bypasses_final_acceptance: "该分支绕过了最终人工验收",
  duplicate_model_ref: "角色模型不能重复选择", invalid_model_ref: "只有智能体角色可以指定模型，且模型标识必须有效",
  invalid_lead_agent: "团队负责人必须是已就绪的智能体成员",
};

const classNames = (...names: Array<string | undefined | false>) => names.filter(Boolean).join(" ");
const displayKeys = (list: string[]) => list.length ? list.join(" · ") : "无";
const evidenceKeys = (text: string) => text.split(/[\s,，、]+/u).filter(Boolean);
const roleLabels = (role: SmartTeamRole) => Object.hasOwn(roleGlyphs, role.key) ? roleGlyphs[role.key] : Array.from(role.name.trim())[0] ?? "·";
const nextKey = (prefix: string, keys: Iterable<string>) => {
  const used = new Set(keys);
  let index = 1;
  while (used.has(`${prefix}-${index}`)) index++;
  return `${prefix}-${index}`;
};
function selectedStep(definition: SmartTeamDefinition): Selection {
  const step = definition.steps.find(({ key }) => key === "dev-c1") ?? definition.steps[0];
  return step ? { type: "step", key: step.key } : { type: "team" };
}

function swapRole(definition: SmartTeamDefinition, key: string, update: (role: SmartTeamRole) => SmartTeamRole): SmartTeamDefinition {
  return { ...definition, roles: definition.roles.map((role) => role.key === key ? update(role) : role) };
}

function cardHeading(title: string, trailing?: ReactNode) {
  return <div className={styles.cardHeading}><b>{title}</b>{trailing}</div>;
}

function Avatar({ kind, children, large }: { kind: Glyph; children: ReactNode; large?: boolean }) {
  return <span aria-hidden="true" className={classNames(styles.avatar, kind === "agent" && styles.avatarAgent, large && styles.avatarLarge)}>{children}</span>;
}
function Badge({ kind, children }: { kind?: Glyph | "warning" | "success"; children: ReactNode }) {
  const variants = { human: styles.humanBadge, agent: styles.agentBadge, warning: styles.warningBadge, success: styles.successBadge };
  return <span className={classNames(styles.badge, kind && variants[kind])}>{children}</span>;
}

class DesignerError extends Error {
  constructor(message: string, readonly issues: SmartTeamDefinitionIssue[] = []) { super(message); }
}
async function command<Result>(apiBase: string, payload: { action: Action; teamId: string; definition?: SmartTeamDefinition; expectedRevision?: number }): Promise<Result> {
  const response = await fetch(apiBase, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => null) as { ok: boolean; result?: Result; error?: string; issues?: SmartTeamDefinitionIssue[] } | null;
  if (!response.ok || !body?.ok || body.result === undefined) {
    throw new DesignerError(body?.error || "请求未完成，请重试。", Array.isArray(body?.issues) ? body.issues : []);
  }
  return body.result;
}

/** The editor owns the unsubmitted draft and the most recent revision returned by its project API. */
export function SmartTeamDesigner(props: SmartTeamDesignerProps) {
  return <Designer key={`${props.apiBase ?? props.projectId}:${props.team.id}:${props.initialView ?? "designer"}`} {...props} />;
}

function Designer({ projectId, projectName, apiBase, contextHref, embedded, backHref, headerAccessory, team, options, mayManage, initialView = "designer" }: SmartTeamDesignerProps) {
  const commandBase = apiBase ?? `/api/projects/${encodeURIComponent(projectId)}/smart-teams`;
  const [view, setView] = useState<View>(initialView);
  const [draft, setDraft] = useState(team);
  const [dirty, setDirty] = useState(false);
  const [selection, setSelection] = useState<Selection>(() => selectedStep(team.definition));
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<Action | null>(null);
  const [flash, setFlash] = useState("");
  // 角色模型候选来自网关上报的模型站点清单；加载失败时退化为手工录入。
  const [modelOptions, setModelOptions] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [issues, setIssues] = useState<SmartTeamDefinitionIssue[]>([]);
  const [publishedRevision, setPublishedRevision] = useState<number>();
  const lock = useRef(false);
  const id = useId();
  const definition = draft.definition;
  const step = selection.type === "step" ? definition.steps.find(({ key }) => key === selection.key) : undefined;
  const role = definition.roles.find(({ key }) => key === (selection.type === "role" ? selection.key : step?.roleKey));
  const gates = definition.steps.filter(({ kind }) => kind === "gate").length;
  const bound = definition.roles.flatMap((item): MemberBinding[] => item.memberIds.map((memberId) => ({ role: item, id: memberId, option: options.find(({ id: optionId, kind }) => optionId === memberId && kind === item.kind) })));
  const membersOfKind = (kind: Glyph) => new Set(bound.filter(({ role }) => role.kind === kind).map(({ id }) => id)).size;
  const count = `${membersOfKind("human")} 人 + ${membersOfKind("agent")} 智能体`;
  const editAllowed = mayManage && !busy;
  const status = mayManage ? dirty ? "有未保存更改" : "草稿已保存" : "只读";
  const choose = (value: Selection, edit = false) => { setSelection(value); setEditing(edit); };
  function change(next: SmartTeamDefinition) {
    if (!editAllowed) return;
    setDraft((current) => ({ ...current, definition: next }));
    setDirty(true);
    setIssues([]);
    setError("");
    setFlash("");
  }
  function addStep() {
    const key = nextKey("step", definition.steps.map((item) => item.key));
    change({ ...definition, steps: [...definition.steps, { key, name: "新工序", kind: "platform", dependsOn: [], inputs: [], outputs: [] }] });
    choose({ type: "step", key }, true);
  }
  function addRole() {
    const key = nextKey("role", definition.roles.map((item) => item.key));
    change({ ...definition, roles: [...definition.roles, { key, name: "新角色", kind: "agent", memberIds: [] }] });
    choose({ type: "role", key }, true);
  }
  function removeRole(target: SmartTeamRole) {
    change({ ...definition, roles: definition.roles.filter(({ key }) => key !== target.key), steps: definition.steps.map((item) => {
      if (item.roleKey !== target.key) return item;
      const next = { ...item };
      delete next.roleKey;
      return next;
    }) });
    choose(selectedStep(definition));
  }
  function removeStep(target: SmartTeamStep) {
    const next = { ...definition, steps: definition.steps.filter(({ key }) => key !== target.key).map((item) => ({ ...item, dependsOn: item.dependsOn.filter((key) => key !== target.key) })) };
    change(next);
    choose(selectedStep(next));
  }
  function openMembers() {
    setView("members");
    setFlash("");
    setError("");
    setIssues([]);
  }
  function backToDesigner() {
    setView("designer");
    setError("");
    setIssues([]);
  }
  async function perform(action: Action, memberChange?: SmartTeamDefinition) {
    if (!mayManage || lock.current) return;
    lock.current = true;
    setBusy(action);
    setError("");
    setIssues([]);
    setFlash("");
    try {
      let current = draft;
      if (action === "save" || (action === "preview" && dirty)) {
        current = await command<SmartTeamDraft>(commandBase, { action: "save", teamId: draft.id, definition: memberChange ?? draft.definition, expectedRevision: draft.revision });
        setDraft(current);
        setDirty(false);
      }
      if (action === "preview") {
        const result = await command<{ issues: SmartTeamDefinitionIssue[] }>(commandBase, { action, teamId: current.id });
        setIssues(result.issues);
        if (!result.issues.length) setFlash("定义校验通过");
      } else if (action === "publish") {
        const result = await command<{ version: number; sourceRevision: number }>(commandBase, { action, teamId: current.id, expectedRevision: current.revision });
        setDraft({ ...current, publishedVersion: result.version });
        setPublishedRevision(result.sourceRevision);
        setFlash(`团队版本 v${result.version} 已发布`);
      } else {
        if (memberChange) setView("designer");
        setFlash(memberChange ? "成员绑定已保存" : "草稿保存成功");
      }
    } catch (cause) {
      if (cause instanceof DesignerError) { setError(cause.message); setIssues(cause.issues); }
      else setError("请求未完成，请检查网络后重试。");
    } finally {
      setBusy(null);
      lock.current = false;
    }
  }
  function assign(candidate: SmartTeamMemberOption, target: SmartTeamRole) {
    const option = options.find(({ id, kind }) => id === candidate.id && kind === target.kind);
    if (!editAllowed || !option || target.memberIds.includes(option.id)) return;
    void perform("save", swapRole(definition, target.key, (item) => ({ ...item, memberIds: [...item.memberIds, option.id] })));
  }
  const unbind = (binding: MemberBinding) => {
    if (!editAllowed) return;
    void perform("save", swapRole(definition, binding.role.key, (item) => ({ ...item, memberIds: item.memberIds.filter((memberId) => memberId !== binding.id) })));
  };
  const summary = `草稿 v${draft.revision} · ${definition.roles.length} 类角色 · ${definition.steps.length} 道工序 · ${gates} 道人工门禁`;
  const issueList = <>
    {error && <div className={styles.error} role="alert">{error}</div>}
    {issues.length > 0 && <div className={styles.issueBox} role="alert"><b>发布被拦下：{issues.length} 项待解决</b>
      <p className={styles.muted}>团队草稿已保存，但发布校验不通过。下面列出的工序需要先补齐执行成员；智能体工序必须有就绪执行器。</p><ul>
      {issues.map((issue, index) => {
        const item = definition.steps.find(({ key }) => key === issue.stepKey);
        const issueRole = definition.roles.find(({ key }) => key === issue.roleKey);
        const title = item?.name ?? issueRole?.name ?? issue.stepKey ?? issue.roleKey;
        const message = `${title ? `${title}：` : ""}${issueMessage[issue.code] ?? "定义校验未通过"}${issue.value ? `（${issue.value}）` : ""}`;
        return <li key={`${issue.code}-${index}`}>{item ? <button type="button" onClick={() => choose({ type: "step", key: item.key })}>{message}</button> : message}</li>;
      })}
    </ul>
    {issues.some((issue) => issue.code === "executor_not_configured") ? <a className={styles.muted} href={`${contextHref ?? `/projects/${encodeURIComponent(projectId)}/smart-teams`}?view=members&team=${encodeURIComponent(draft.id)}`}>去「成员与角色」绑定就绪智能体，或把智能体工序改为人员/平台 →</a> : null}
    </div>}
    {flash && <div className={styles.successNotice} role="status">{flash}</div>}
  </>;

  if (view === "members") return <MemberView projectId={projectId} projectName={projectName} contextHref={contextHref} definition={definition} bound={bound} options={mayManage ? options : []} count={count} busy={Boolean(busy)} mayManage={mayManage}
    initialRole={role} onBack={backToDesigner} onAssign={assign} onUnbind={unbind} issueList={issueList} />;

  return <section className={classNames(styles.screen, embedded && styles.embedded)} aria-label="智能团队设计器">
    <header className={styles.top}>
      <div className={styles.titleBlock}><div className={styles.crumb}>{backHref ? <a className={styles.backLink} href={backHref}>← 返回团队</a> : null}<span>HumanThread · 团队设计器</span></div>
        <h1>{definition.name.trim() || "未命名团队"}
          {mayManage ? <button type="button" className={styles.titleEdit} disabled={!editAllowed} onClick={() => choose({ type: "team" }, true)} aria-label="编辑团队名称">编辑名称</button> : null}
          <small>{summary}</small>
        </h1>
      </div>
      <div className={styles.actions}>
        {headerAccessory}
        <span className={classNames(styles.chip, mayManage && !dirty && styles.successBadge)}>{status}</span>
        {mayManage && <>
          <button type="button" disabled={!editAllowed} className={classNames(styles.button, styles.chipButton)} onClick={() => void perform("preview")}>预览定义</button>
          <button type="button" disabled={!editAllowed || !dirty} className={styles.button} onClick={() => void perform("save")}>{busy === "save" ? "保存中…" : "保存草稿"}</button>
          <button type="button" disabled={!editAllowed || dirty || publishedRevision === draft.revision || (draft.publishedVersion === 0 && !definition.steps.length)} className={classNames(styles.button, styles.primary)} onClick={() => void perform("publish")}>发布团队版本</button>
        </>}
      </div>
    </header>
    <div className={styles.retirementBanner} role="note">
      智能团队已取代 Loop：请以专业角色与职责为主配置团队成员；协作流程只描述交接与门禁，不再创建旧 Loop。
    </div>
    <div className={styles.designerGrid}>
      <section className={styles.card} aria-label="专业角色与职责">
        {cardHeading("专业角色与职责", <span className={styles.muted}>{count}</span>)}
        <div className={styles.roleList}>
          {(["human", "agent"] as const).map((kind) => <div key={kind} className={styles.roleGroup}>
            <div className={styles.groupLabel}>{kind === "human" ? "人" : "智能体"}</div>
            {definition.roles.filter((item) => item.kind === kind).length === 0 && <p className={styles.groupLabel}>暂无{roleTypes[kind]}角色</p>}
            {definition.roles.filter((item) => item.kind === kind).flatMap((item) => {
              const duties = definition.steps.filter(({ roleKey }) => roleKey === item.key).map(({ name }) => name);
              const members = bound.filter(({ role: target }) => target.key === item.key);
              const rows = members.length ? members : [{ role: item, id: "", option: undefined }];
              return rows.map(({ id: memberId, option }) => <button key={`${item.key}:${memberId}`} type="button"
                data-selected={selection.type === "role" ? selection.key === item.key : selection.type === "step" && step?.roleKey === item.key && item.memberIds.length === 1}
                className={styles.roleRow} aria-label={option ? `${item.name} · ${option.name}` : `${item.name}角色`} onClick={() => choose({ type: "role", key: item.key })}>
                <Avatar kind={kind}>{kind === "human" && option ? Array.from(option.name)[0] : roleLabels(item)}</Avatar>
                <span className={styles.roleCopy}><b>{option ? option.name : item.name}</b><small>{duties.length ? `职责：${duties.join(" / ")}` : "职责：尚未分配"}{option ? ` · ${item.name}角色 · ${option.ready ? "已就绪" : "未就绪"}` : memberId ? " · 成员状态不可用" : " · 尚未绑定"}</small></span>
                {kind === "human" ? <Badge kind="human">人</Badge> : <span aria-hidden="true" data-ready={option?.ready === true} className={styles.statusDot} />}
              </button>);
            })}
          </div>)}
        </div>
        {mayManage && <div className={styles.footer}>
          <button type="button" className={styles.button} disabled={!editAllowed || definition.roles.length >= 64} onClick={addRole}>新增角色</button>
          <button type="button" className={classNames(styles.button, styles.flexButton)} disabled={!editAllowed} onClick={openMembers}>＋ 添加成员 / 角色</button>
        </div>}
      </section>
      <Canvas definition={definition} selected={step?.key} mayManage={mayManage} busy={Boolean(busy)} onStep={(key, edit) => choose({ type: "step", key }, edit)} onAdd={addStep} />
      <aside className={classNames(styles.card, styles.inspector)} aria-label="定义检查器">
        {cardHeading(step?.name || (selection.type === "role" ? role?.name : "团队定义") || "团队定义", step ? <Badge {...(step.kind === "agent" ? { kind: "agent" } : step.kind === "gate" ? { kind: "warning" } : step.kind === "human" ? { kind: "human" } : {})}>{kindName[step.kind]}</Badge> : null)}
        <div className={styles.inspectorBody}>
          {issueList}
          {editing && mayManage ? <fieldset disabled={Boolean(busy)} className={styles.unstyledFieldset}>
            {step ? <StepEditor key={`${step.key}:${draft.revision}`} id={id} definition={definition} step={step} onEdit={(next) => change({ ...definition, steps: definition.steps.map((item) => item.key === step.key ? next : item) })} onDelete={() => removeStep(step)} /> : selection.type === "role" && role ? <>
              <div className={styles.detailSection}><label htmlFor={`${id}-role-name`}>角色名称</label><input id={`${id}-role-name`} maxLength={100} value={role.name} onChange={(event) => change(swapRole(definition, role.key, (item) => ({ ...item, name: event.target.value })))} /></div>
              <div className={styles.detailSection}><label htmlFor={`${id}-role-kind`}>角色类型</label><select id={`${id}-role-kind`} disabled={role.memberIds.length > 0} value={role.kind} onChange={(event) => change(swapRole(definition, role.key, (item) => ({ ...item, kind: event.target.value as Glyph })))}>
                <option value="agent">智能体</option><option value="human">人类成员</option>
              </select>{role.memberIds.length > 0 && <small className={styles.muted}>变更类型前须解除当前成员绑定。</small>}</div>
              {role.kind === "agent" && <RoleModelPriority
                roleKey={role.key}
                apiBase={commandBase}
                refs={role.modelRefs ?? []}
                onChange={(modelRefs) => change(swapRole(definition, role.key, (item) => ({ ...item, modelRefs })))}
              />}
              <div className={styles.detailSection}><span className={styles.label}>负责工序</span><div>{displayKeys(definition.steps.filter(({ roleKey }) => roleKey === role.key).map(({ name }) => name))}</div></div>
              <div className={styles.detailSection}><button type="button" className={classNames(styles.button, styles.danger)} onClick={() => removeRole(role)}>删除角色</button></div>
            </> : <>
              <div className={styles.detailSection}><label htmlFor={`${id}-team-name`}>团队名称</label><input id={`${id}-team-name`} maxLength={100} value={definition.name} onChange={(event) => change({ ...definition, name: event.target.value })} /></div>
              {/* 负责人的智能体成员：承接通用问题并按需分发，与角色列表分离。 */}
              <div className={styles.detailSection}>
                <label htmlFor={`${id}-team-lead`}>团队负责人（主会话）</label>
                <select id={`${id}-team-lead`} value={definition.leadAgentId ?? ""}
                  onChange={(event) => {
                    const { leadAgentId: _previous, ...rest } = definition;
                    change(event.target.value ? { ...rest, leadAgentId: event.target.value } : rest);
                  }}>
                  <option value="">不配置</option>
                  {definition.roles.filter((item) => item.kind === "agent")
                    .flatMap((item) => item.memberIds.map((memberId) => ({ roleName: item.name, memberId })))
                    .map((entry) => <option key={entry.memberId} value={entry.memberId}>{entry.roleName} · {entry.memberId.slice(0, 8)}</option>)}
                </select>
                <small className={styles.muted}>负责人承接不属于任何角色的通用问题，并把涉及多角色的工作拆解分发；人类负责人仍负责审批与兜底。</small>
              </div>
            </>}
          </fieldset> : <>
            {step ? <>
              <Detail label="职责"><b>{step.name}</b><div className={styles.muted}>{role ? `${role.name} · ${roleTypes[role.kind]}` : kindName[step.kind]}</div></Detail>
              <Detail label="输入 → 输出"><div>{displayKeys(step.inputs)}</div><div className={styles.muted}>→ {displayKeys(step.outputs)}</div></Detail>
              <Detail label="前置依赖">{displayKeys(step.dependsOn.map((key) => definition.steps.find((item) => item.key === key)?.name ?? key))}</Detail>
              <Detail label={step.kind === "agent" ? "执行配置" : "绑定成员"}>{role ? bound.some((item) => item.role.key === role.key && item.option?.ready) ? "已绑定就绪成员" : step.kind === "agent" ? "执行器未配置或尚未就绪" : "尚未绑定可用项目人员" : "不分配个人角色"}</Detail>
              <Detail label="权限与发布">{step.kind === "handoff" ? "记录交接信息，不会自动部署。" : "使用项目策略；人工验收不会自动发布。"}</Detail>
              <Detail label="验收门禁">{step.finalAcceptance ? "最终人工验收" : step.kind === "gate" ? "由已绑定的项目审批人确认" : "前置工序与所需证据齐备后才可执行"}</Detail>
            </> : selection.type === "role" && role ? <>
              <Detail label="职责">{displayKeys(definition.steps.filter(({ roleKey }) => roleKey === role.key).map(({ name }) => name))}</Detail>
              <Detail label="角色类型">{roleTypes[role.kind]}</Detail>
              <Detail label="绑定成员">{role.memberIds.length ? `${role.memberIds.length} 位成员` : "尚未绑定"}</Detail>
            </> : <>
              <Detail label="团队名称">{definition.name}</Detail>
              <Detail label="发布版本">{draft.publishedVersion ? `v${draft.publishedVersion}` : "尚未发布"}</Detail>
              <Detail label="工序编辑">从画布选择工序，编辑执行角色、依赖和证据。</Detail>
            </>}
          </>}
        </div>
        {mayManage && <div className={styles.footer}>
          {/*
            Keep one primary action (校验定义) plus at most one contextual action.
            "编辑团队名称" only belongs to the team selection; showing it beside a
            selected step made the footer read as unrelated buttons.
          */}
          <button type="button" className={classNames(styles.button, styles.primary, styles.flexButton)} disabled={!editAllowed} onClick={() => void perform("preview")}>{busy === "preview" ? "校验中…" : "校验定义"}</button>
          {step || (selection.type === "role" && role) ? <div className={styles.footerSecondary} data-step-secondary-actions>
            <button type="button" className={styles.button} disabled={!editAllowed} onClick={() => choose(selection, !editing)}>{editing ? (step ? "完成工序编辑" : "完成角色编辑") : (step ? "编辑工序" : "编辑角色")}</button>
            {step && !editing && role && <button type="button" className={styles.button} disabled={!editAllowed} onClick={() => choose({ type: "role", key: role.key }, true)}>编辑执行角色</button>}
          </div> : null}
        </div>}
      </aside>
    </div>
  </section>;
}

/**
 * 角色模型优先级：数组顺序即优先级，执行时取第一个可用的。
 * 模型标识来自网关模型站点，这里用文本录入避免引入跨系统读取依赖。
 */
function RoleModelPriority({ roleKey, refs, apiBase, onChange }: {
  roleKey: string;
  refs: readonly string[];
  /** 团队接口基地址；进入角色编辑时才按需拉取可用模型。 */
  apiBase: string;
  onChange: (next: string[]) => void;
}) {
  const [draft, setDraft] = useState("");
  const [options, setOptions] = useState<string[]>([]);
  const add = () => {
    const value = draft.trim();
    if (!value || refs.includes(value)) return;
    onChange([...refs, value]);
    setDraft("");
  };
  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= refs.length) return;
    const next = [...refs];
    const [item] = next.splice(index, 1);
    if (item === undefined) return;
    next.splice(target, 0, item);
    onChange(next);
  };
  return <div className={styles.detailSection} role="group" aria-label="角色模型优先级">
    <span className={styles.label}>模型优先级</span>
    <small className={styles.muted}>按顺序尝试，前一个不可用时自动回退到下一个。</small>
    {refs.length > 0 && <ol className={styles.modelPriorityList}>
      {refs.map((ref, index) => <li key={`${roleKey}:${ref}`} className={styles.modelPriorityItem}>
        <span>{ref}</span>
        <button type="button" aria-label={`上移 ${ref}`} disabled={index === 0} onClick={() => move(index, -1)}>↑</button>
        <button type="button" aria-label={`下移 ${ref}`} disabled={index === refs.length - 1} onClick={() => move(index, 1)}>↓</button>
        <button type="button" aria-label={`移除 ${ref}`} onClick={() => onChange(refs.filter((item) => item !== ref))}>移除</button>
      </li>)}
    </ol>}
    <div className={styles.modelPriorityAdd}>
      {options.length === 0 ? <button type="button" className={styles.button} onClick={() => {
        // 用户显式请求候选时才发请求，避免影响设计器首屏与既有交互。
        void (async () => {
          try {
            const response = await fetch(`${apiBase}/models`, { headers: { accept: "application/json" } });
            if (!response || !response.ok) return;
            const payload = await response.json().catch(() => null) as { result?: { models?: unknown } } | null;
            const raw = payload?.result?.models;
            const models = Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
            if (models.length > 0) setOptions(models);
          } catch {
            // 保持手工录入。
          }
        })();
      }}>加载可用模型</button> : null}
      {options.length > 0 ? <select aria-label="选择模型" value={draft} onChange={(event) => setDraft(event.target.value)}>
        <option value="">选择可用模型…</option>
        {options.filter((option) => !refs.includes(option)).map((option) => <option key={option} value={option}>{option}</option>)}
      </select> : <input aria-label="添加模型标识" value={draft} maxLength={191} placeholder="例如 deepseek-v4.1-flash"
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); add(); } }} />}
      <button type="button" className={styles.button} onClick={add} disabled={!draft.trim()}>添加模型</button>
    </div>
  </div>;
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return <div className={styles.detailSection}><span className={styles.label}>{label}</span><div className={styles.detailValue}>{children}</div></div>;
}

function StepEditor({ id, definition, step, onEdit, onDelete }: { id: string; definition: SmartTeamDefinition; step: SmartTeamStep; onEdit: (value: SmartTeamStep) => void; onDelete: () => void }) {
  const [inputs, setInputs] = useState(() => step.inputs.join(", "));
  const [outputs, setOutputs] = useState(() => step.outputs.join(", "));
  const requiredRole = step.kind === "gate" ? "human" : step.kind;
  const eligible = definition.roles.filter(({ kind }) => kind === requiredRole);
  return <>
    <div className={styles.detailSection}><label htmlFor={`${id}-step-name`}>工序名称</label><input id={`${id}-step-name`} maxLength={100} value={step.name} onChange={(event) => onEdit({ ...step, name: event.target.value })} /></div>
    <div className={styles.detailSection}><label htmlFor={`${id}-step-kind`}>工序类型</label><select id={`${id}-step-kind`} value={step.kind} onChange={(event) => {
      const kind = event.target.value as SmartTeamStepKind;
      const { roleKey, finalAcceptance, ...rest } = step;
      const nextRoleKind = kind === "gate" ? "human" : kind;
      onEdit({ ...rest, kind, ...(roleKey && definition.roles.some((item) => item.key === roleKey && item.kind === nextRoleKind) && { roleKey }), ...(kind === "gate" && finalAcceptance && { finalAcceptance }) });
    }}>{Object.entries(kindName).map(([kind, name]) => <option key={kind} value={kind}>{name}</option>)}</select></div>
    {requiredRole === "agent" || requiredRole === "human" ? <div className={styles.detailSection}><label htmlFor={`${id}-step-role`}>执行角色</label><select id={`${id}-step-role`} value={step.roleKey ?? ""} onChange={(event) => {
      const next = { ...step };
      delete next.roleKey;
      const key = event.target.value;
      onEdit(key ? { ...next, roleKey: key } : next);
    }}><option value="">选择角色</option>{eligible.map((item) => <option key={item.key} value={item.key}>{item.name}</option>)}</select></div> : null}
    {step.kind === "gate" && <div className={styles.detailSection}><label className={styles.inlineField}><input type="checkbox" checked={Boolean(step.finalAcceptance)} onChange={(event) => {
      const next = { ...step };
      delete next.finalAcceptance;
      onEdit(event.target.checked ? { ...next, finalAcceptance: true } : next);
    }} />最终人工验收</label></div>}
    <div className={styles.detailSection}><fieldset className={styles.unstyledFieldset}>
      <legend className={styles.label}>前置依赖</legend>
      <div className={styles.dependencies}>{definition.steps.filter(({ key }) => key !== step.key).map((item) => <label key={item.key} className={styles.inlineField}><input type="checkbox" checked={step.dependsOn.includes(item.key)} onChange={(event) => onEdit({ ...step, dependsOn: event.target.checked ? [...step.dependsOn, item.key] : step.dependsOn.filter((key) => key !== item.key) })} />{item.name || item.key}</label>)}</div>
      {definition.steps.length <= 1 && <small className={styles.muted}>没有其他工序。</small>}
    </fieldset></div>
    <div className={styles.detailSection}>
      <label htmlFor={`${id}-inputs`}>输入证据键</label><textarea id={`${id}-inputs`} rows={2} value={inputs} onChange={(event) => { setInputs(event.target.value); onEdit({ ...step, inputs: evidenceKeys(event.target.value) }); }} />
      <label htmlFor={`${id}-outputs`}>输出证据键</label><textarea id={`${id}-outputs`} rows={2} value={outputs} onChange={(event) => { setOutputs(event.target.value); onEdit({ ...step, outputs: evidenceKeys(event.target.value) }); }} />
      <small className={styles.muted}>填写以小写英文开头的证据键，可用逗号或换行分隔。</small>
    </div>
    <div className={styles.detailSection}><button type="button" className={classNames(styles.button, styles.danger)} onClick={onDelete}>删除工序</button></div>
  </>;
}

interface Point { x: number; y: number }
const canvasWidth = 720;
const canvasNodeWidth = 150;
const canvasNodeHeight = 48;
const referenceLayout: Readonly<Record<string, Point>> = {
  clarify: { x: 265, y: 24 }, prd: { x: 455, y: 24 }, "approve-prd": { x: 360, y: 96 },
  design: { x: 265, y: 168 }, "approve-design": { x: 455, y: 168 }, "dev-c1": { x: 280, y: 247 }, "dev-c2": { x: 440, y: 247 },
  "test-integration": { x: 360, y: 319 }, "automated-test": { x: 75, y: 391 }, "independent-review": { x: 265, y: 391 }, acceptance: { x: 455, y: 391 }, "release-handoff": { x: 645, y: 391 },
};
const referenceSummary: Readonly<Record<string, string>> = {
  clarify: "目标 · 范围 · 验收标准", prd: "产物：PRD + 验收清单", design: "接口 · 数据 · 风险", "dev-c1": "重试与监控告警", "dev-c2": "降级开关",
  "test-integration": "两分支及三项交付齐全", "automated-test": "报告 · 复现步骤", "independent-review": "通过 / 退回", "release-handoff": "独立授权 · 不自动部署",
};
function connector(start: Point, end: Point) {
  if (start.y === end.y && start.x !== end.x) {
    const direction = end.x > start.x ? 1 : -1;
    return `M ${start.x + direction * (canvasNodeWidth / 2 + 4)} ${start.y} H ${end.x - direction * (canvasNodeWidth / 2 + 5)}`;
  }
  if (start === end) return "";
  const direction = end.y > start.y ? 1 : -1;
  const from = start.y + direction * canvasNodeHeight / 2;
  const to = end.y - direction * (canvasNodeHeight / 2 + 5);
  const middle = (from + to) / 2;
  return `M ${start.x} ${from} V ${middle} H ${end.x} V ${to}`;
}

function Canvas({ definition, selected, mayManage, busy, onStep, onAdd }: {
  definition: SmartTeamDefinition; selected: string | undefined; mayManage: boolean; busy: boolean;
  onStep: (key: string, edit?: boolean) => void; onAdd: () => void;
}) {
  const marker = useId();
  const [scale, setScale] = useState(100);
  const reference = definition.steps.length === 12 && definition.steps.every(({ key }) => Object.hasOwn(referenceLayout, key));
  const steps = definition.steps;
  const gates = steps.filter(({ kind }) => kind === "gate");
  const roles = new Map(definition.roles.map((item) => [item.key, item]));
  const points = new Map(steps.map(({ key }, index) => [key, (reference ? referenceLayout[key] : undefined) ?? {
    x: 75 + ((Math.floor(index / 4) % 2 ? 3 - index % 4 : index % 4) * 190), y: 28 + Math.floor(index / 4) * 78,
  }]));
  const height = reference ? 420 : Math.max(60, 55 + (Math.ceil(steps.length / 4) - 1) * 78);
  const left = steps.find(({ key }) => key === "dev-c1");
  const right = steps.find(({ key }) => key === "dev-c2");
  const parallel = reference && left && right && left.dependsOn.length > 0 && left.dependsOn.length === right.dependsOn.length
    && left.dependsOn.every((dependency) => right.dependsOn.includes(dependency));
  const edges = steps.flatMap((target) => target.dependsOn.flatMap((dependency) => {
    const start = points.get(dependency);
    const end = points.get(target.key);
    if (!start || !end || start === end) return [];
    return [{ key: `${dependency}-${target.key}`, from: start, to: end }];
  }));

  return <section className={styles.canvas} aria-label="专业协作流程">
    <div className={styles.canvasHeader}><b>专业协作流程</b><span className={styles.chip}>{reference ? "研发流水线" : "团队流程"}</span><span className={styles.chip}>门禁 {gates.length}</span>
      <span className={classNames(styles.muted, styles.canvasHint)}>{mayManage ? "点击查看 · 双击编辑" : "点击查看"}</span>
      {mayManage && <button type="button" className={classNames(styles.button, styles.smallButton)} disabled={busy || steps.length >= 128} onClick={onAdd}>新增工序</button>}
    </div>
    <div className={styles.canvasBody}>
      {steps.length === 0 ? <div className={styles.emptyCanvas}><b>还没有工序</b><span>添加工序后即可配置角色、依赖与证据。</span></div> : <div className={styles.diagramViewport}>
        <div className={styles.diagram} style={{ width: canvasWidth, height, zoom: scale / 100 }}>
          {parallel && <div className={styles.parallelGroup} aria-label="并行工序"><span>并行</span></div>}
          <svg aria-hidden="true" className={styles.edges} viewBox={`0 0 ${canvasWidth} ${height}`}>
            <defs><marker id={marker} markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto" markerUnits="userSpaceOnUse"><path d="M0,0 L7,3.5 L0,7 Z" fill="#aab9ca" /></marker></defs>
            {edges.map(({ key, from, to }, index) => <path key={`${key}-${index}`} d={connector(from, to)} markerEnd={`url(#${marker})`} data-backward={from.y > to.y} />)}
          </svg>
          {steps.map((item, index) => {
            const point = points.get(item.key)!;
            const role = roles.get(item.roleKey ?? "");
            const gateIndex = gates.indexOf(item) + 1;
            const label = item.kind === "agent" ? (item.key === "dev-c1" ? "C1" : item.key === "dev-c2" ? "C2" : role ? roleLabels(role) : "Agent") : item.kind === "human" || item.kind === "gate" ? "人" : "平台";
            const hint = item.kind === "gate" ? `人工门禁 ${gateIndex}${role ? ` · ${role.name}` : ""}` : reference && referenceSummary[item.key] ? referenceSummary[item.key] : displayKeys(item.outputs);
            return <button key={`${item.key}-${index}`} type="button" className={styles.node} data-kind={item.kind} data-selected={selected === item.key} aria-label={`工序：${item.name || item.key}`}
              style={{ left: point.x, top: point.y } as CSSProperties} onClick={() => onStep(item.key)} onDoubleClick={() => { if (mayManage && !busy) onStep(item.key, true); }}>
              <span className={styles.nodeTitle}><b>{item.name || "未命名工序"}</b><Badge {...(item.kind === "agent" ? { kind: "agent" } : item.kind === "human" || item.kind === "gate" ? { kind: "human" } : {})}>{label}</Badge></span>
              <span className={styles.nodeHint}>{hint}</span>
            </button>;
          })}
        </div>
      </div>}
    </div>
    <div className={styles.zoom}><button type="button" aria-label="缩小画布" disabled={scale <= 60} onClick={() => setScale(scale - 10)}>−</button><span>{scale}%</span><button type="button" aria-label="放大画布" disabled={scale >= 150} onClick={() => setScale(scale + 10)}>＋</button></div>
  </section>;
}

function MemberView({ projectId, projectName, contextHref, definition, bound, options, initialRole, count, busy, mayManage, issueList, onBack, onAssign, onUnbind }: {
  projectId: string; projectName: string | undefined; contextHref: string | undefined; definition: SmartTeamDefinition; bound: MemberBinding[]; options: SmartTeamMemberOption[];
  initialRole: SmartTeamRole | undefined; count: string; busy: boolean; mayManage: boolean; issueList: ReactNode;
  onBack: () => void; onAssign: (member: SmartTeamMemberOption, role: SmartTeamRole) => void; onUnbind: (member: MemberBinding) => void;
}) {
  const id = useId();
  const [tab, setTab] = useState<Glyph>(initialRole?.kind ?? "agent");
  const [roleKey, setRoleKey] = useState(initialRole?.key ?? "");
  const [candidateId, setCandidateId] = useState("");
  const roles = definition.roles.filter(({ kind }) => kind === tab);
  const target = roles.find(({ key }) => key === roleKey) ?? roles[0];
  const optionsForTab = options.filter(({ kind }) => kind === tab);
  const candidates = optionsForTab.filter(({ id }) => !target?.memberIds.includes(id));
  const candidate = candidates.find(({ id }) => id === candidateId);
  const steps = definition.steps.filter(({ roleKey }) => roleKey === target?.key);
  const candidateLabel = tab === "agent" ? "执行配置" : "项目成员";
  const projectHref = contextHref ?? `/projects/${encodeURIComponent(projectId)}`;
  // Agent readiness is decided by server-side facts, not by the profile existing.
  const agentProfiles = options.filter(({ kind }) => kind === "agent");
  const agentSummary = summarizeAgentReadiness({ profiles: agentProfiles, projectAllowsAny: agentProfiles.length > 0, runnerAvailable: agentProfiles.some((profile) => profile.ready) });
  const agentReadiness = describeAgentReadiness({
    profileCount: agentProfiles.length,
    allowedProfileCount: agentProfiles.length,
    runnerAvailable: agentProfiles.some((profile) => profile.ready),
    modelSiteAvailable: agentProfiles.some((profile) => profile.ready),
  }, projectId);
  const agentFixHref = candidate?.ready ? "" : agentReadiness.fixHref;
  const agentFixLabel = agentReadiness.fixLabel;
  const anyGate = definition.steps.some(({ kind }) => kind === "gate");
  const allGatesReady = anyGate && definition.steps.filter(({ kind }) => kind === "gate").every((item) => bound.some(({ role, option }) => role.key === item.roleKey && option?.kind === "human" && option.ready));
  const roster = [...bound].sort((a, b) => Number(a.role.kind === "agent") - Number(b.role.kind === "agent"));
  const memberFields: { label: string; value: ReactNode }[] = tab === "agent" ? [
    { label: "模型与 Worker", value: candidate?.ready
      ? "执行配置已通过就绪检查"
      : <span role="status" data-agent-readiness="not-ready">{agentReadiness.reason}{agentFixHref ? <> · <a href={agentFixHref}>{agentFixLabel}</a></> : null}</span> },
    { label: "单任务预算上限", value: "由项目执行策略管理" },
    { label: "并发上限", value: "由项目执行策略管理" },
    { label: "可访问仓库", value: <a href={`${projectHref}/settings`}>查看项目设置</a> },
  ] : [
    { label: "项目权限", value: candidate?.ready ? "可执行人员工序；审批仍受项目角色限制" : "只能保存为候选；实际权限仍由项目成员角色决定" },
    { label: "角色", value: target?.name ?? "未选择" },
  ];
  function switchTab(kind: Glyph) { setTab(kind); setCandidateId(""); setRoleKey(""); }

  return <section className={styles.screen} aria-label="添加智能团队成员">
    <header className={styles.top}>
      <div className={styles.titleBlock}><div className={styles.crumb}>HumanThread · 团队 / 成员</div><h1>往团队里加人，也加智能体<small>人负责决策与验收，智能体负责执行与产出</small></h1></div>
      <div className={styles.actions}><span className={styles.chip}>{definition.name}</span><a className={styles.chip} href={`#${id}-readiness`}>权限与就绪</a><button type="button" className={styles.button} disabled={busy} onClick={onBack}>取消</button></div>
    </header>
    <div className={styles.memberGrid}>
      <section className={styles.card} aria-label="添加成员">
        {cardHeading("添加成员", <div className={styles.tabs}>
          <button type="button" className={styles.button} aria-pressed={tab === "human"} disabled={busy} onClick={() => switchTab("human")}>绑定项目成员</button>
          <button type="button" className={styles.button} aria-pressed={tab === "agent"} disabled={busy} onClick={() => switchTab("agent")}>添加智能体</button>
        </div>)}
        <div className={styles.memberBody}>
          {issueList}
          {!mayManage && <p className={styles.muted}>只读 · 只有项目负责人和维护者可绑定成员。</p>}
          <div className={styles.fieldGrid}>
            <label className={styles.field}><span>{candidateLabel}</span><select value={candidateId} disabled={!mayManage || busy || !target || !candidates.length} onChange={(event) => setCandidateId(event.target.value)}>
              <option value="">请选择{candidateLabel}</option>{candidates.map((item) => <option key={item.id} value={item.id}>{item.name}{item.ready ? "" : "（未就绪）"}</option>)}
            </select></label>
            <div className={styles.field}><span>所属项目 · 固定</span><div className={styles.fieldValue}>{projectName?.trim() || "当前项目"}</div></div>
          </div>
          {mayManage && optionsForTab.length === 0 && <p className={styles.muted}>{tab === "agent" ? "暂无本项目的执行配置，请先在项目设置中创建执行配置。" : "没有可绑定的项目人员，请先在项目成员设置添加。"}</p>}
          {mayManage && optionsForTab.length > 0 && target && candidates.length === 0 && <p className={styles.muted}>可选成员均已绑定到此角色。</p>}
          <div className={styles.field}>
            <span>从团队角色开始（决定职责与工序门禁）</span>
            <div className={styles.roleCards}>{roles.map((item) => <button type="button" key={item.key} className={styles.roleCard} aria-pressed={target?.key === item.key} disabled={!mayManage || busy} onClick={() => { setRoleKey(item.key); setCandidateId(""); }}>
              <Avatar kind={tab}>{roleLabels(item)}</Avatar><span className={styles.roleCopy}><b>{item.name}</b><small>{definition.steps.filter(({ roleKey }) => roleKey === item.key).map(({ name }) => name).join(" / ") || "尚未分配工序"}</small></span>
            </button>)}</div>
            {roles.length === 0 && <p className={styles.muted}>当前没有对应角色，请在设计器中新增。</p>}
          </div>
          <div className={styles.fieldGrid}>
            {memberFields.map(({ label, value }) => <div className={styles.field} key={label}><span>{label}</span><div className={styles.fieldValue}>{value}</div></div>)}
          </div>
          <div className={styles.field}>
            <span>工具与权限</span>
            <p className={styles.muted}>团队只决定谁负责哪道工序；以下权限来自项目策略，加入团队不会扩大权限。</p><div className={styles.permissionTable}>
              {["读取任务与文档", "写入任务分支代码", "运行测试与构建命令"].map((permission) => <div key={permission} className={styles.permissionRow}><span>{permission}</span><Badge>{tab === "agent" ? "由项目执行策略决定" : "按项目成员权限"}</Badge></div>)}
              {["合并主分支", "发布生产", "访问生产数据"].map((permission) => <div key={permission} className={styles.permissionRow}><span>{permission}</span><Badge kind="warning">项目管理员锁定</Badge></div>)}
            </div>
          </div>
          <div className={styles.readiness} id={`${id}-readiness`}><b>上岗前检查</b>
            <div>{candidate ? candidate.ready ? `${candidate.name} 已通过项目候选就绪检查` : tab === "agent" ? "执行器未配置或尚未就绪；可以保存绑定草稿，但不能作为可用成员。" : "该成员尚未满足执行或审批资格；可记录角色绑定，不会授予权限。" : `尚未选择${candidateLabel}`}</div>
            <div>{anyGate ? allGatesReady ? "人工门禁已绑定可用审批人" : "存在尚未绑定审批人的人工门禁" : "此草稿暂无人工门禁"}</div>
            {tab === "agent" && <a href={`${projectHref}/settings`}>前往项目设置检查执行配置</a>}
          </div>
          <p className={styles.rule}>成员权限受任务范围、项目策略和角色策略约束；团队配置不能解除上游限制。</p>
        </div>
        {mayManage && <div className={styles.footer}>
          <button type="button" disabled={!candidate?.ready || !target || busy} className={classNames(styles.button, styles.primary, styles.flexButton)} onClick={() => { if (candidate && target) onAssign(candidate, target); }}>{busy ? "保存中…" : tab === "agent" ? "添加可用成员" : "绑定成员"}</button>
          <button type="button" disabled={!candidate || !target || busy} className={styles.button} onClick={() => { if (candidate && target) onAssign(candidate, target); }}>先保存草稿</button>
        </div>}
      </section>
      <div className={styles.memberSide}>
        <section className={styles.card} aria-label="成员预览">
          {cardHeading("添加后长这样", <span className={styles.muted}>成员卡片</span>)}
          <div className={styles.memberPreview}><Avatar kind={tab} large>{target ? roleLabels(target) : "＋"}</Avatar>
            <div><div className={styles.previewName}><b>{candidate?.name ?? `未选择${candidateLabel}`}</b><Badge kind={tab}>{tab === "agent" ? "Agent" : "人"}</Badge>{candidate && <Badge kind={candidate.ready ? "success" : "warning"}>{candidate.ready ? "已就绪" : "未就绪"}</Badge>}</div><small className={styles.muted}>{definition.name}{target ? ` · ${target.name}角色` : ""}</small></div>
          </div>
          <div className={styles.previewDetails}>
            <Detail label="职责">{displayKeys(steps.map(({ name }) => name))}</Detail>
            <Detail label="交付物">{displayKeys([...new Set(steps.flatMap(({ outputs }) => outputs))])}</Detail>
            <Detail label="门禁">{displayKeys(steps.filter(({ kind }) => kind === "gate").map(({ name }) => name))}</Detail>
          </div>
        </section>
        <section className={classNames(styles.card, styles.roster)} aria-label="团队现有成员">
          {cardHeading("团队现有成员", <span className={styles.muted}>{count}</span>)}
          <div className={styles.rosterBody}>
            {bound.length === 0 && <p className={styles.muted}>暂无绑定成员</p>}
            {roster.map((item) => <div className={styles.rosterRow} key={`${item.role.key}:${item.id}`}>
              <Avatar kind={item.role.kind}>{item.role.kind === "human" && item.option ? Array.from(item.option.name)[0] : roleLabels(item.role)}</Avatar>
              <span className={styles.roleCopy}><b>{item.option?.name ?? "成员状态不可用"}</b><small>{item.role.name} · {item.option?.ready ? "已就绪" : "未就绪"}</small></span>
              {mayManage && <button type="button" className={classNames(styles.button, styles.smallButton)} disabled={busy} aria-label={`解除${item.option?.name ?? "失效成员"}的${item.role.name}绑定`} onClick={() => onUnbind(item)}>解除绑定</button>}
            </div>)}
          </div>
          <div className={styles.footer}>{mayManage && <a className={styles.chip} href={`${projectHref}/members`}>邀请新成员 → 项目成员设置</a>}<span className={styles.chip}>仅已加入者可绑定</span></div>
        </section>
      </div>
    </div>
  </section>;
}
