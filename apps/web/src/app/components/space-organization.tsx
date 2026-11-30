"use client";

import { useMemo, useState } from "react";
import { Bot, ChevronRight, FolderOpen, Plus, Trash2, User, UsersRound } from "lucide-react";
import type { MemberProfile, SpaceOrganizationView } from "../../lib/orchestration/space-organization-model";
import { buildMemberProfileIndex } from "../../lib/orchestration/space-organization-model";

export function SpaceOrganization({ view, projectBase, spaceId, mayManage = false, modelOptions = [] }: {
  view: SpaceOrganizationView;
  /** Base path for project links, e.g. "/projects"; a client component cannot take a function prop. */
  projectBase?: string;
  spaceId?: string;
  mayManage?: boolean;
  /** 智能员工可选的默认模型清单。 */
  modelOptions?: string[];
}) {
  const [selectedId, setSelectedId] = useState<string | null>(view.tree[0]?.id ?? null);
  const [memberKey, setMemberKey] = useState<string | null>(null);
  // 未分组默认展开，可折叠；它是「还没安排」的成员，放在团队之后。
  const [freeCollapsed, setFreeCollapsed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const profiles = useMemo(() => buildMemberProfileIndex(view, view.agentExecution), [view]);
  const flat = useMemo(() => flatten(view.tree), [view]);
  const selected = flat.find((node) => node.id === selectedId) ?? null;
  const profile = memberKey ? profiles.get(memberKey) ?? null : null;

  async function mutate(body: Record<string, unknown>) {
    setBusy(true); setNotice("");
    try {
      const response = await fetch("/api/space-teams", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || payload.ok !== true) throw new Error(payload.error ?? "操作失败");
      window.location.reload();
    } catch (reason) {
      setNotice(reason instanceof Error ? reason.message : "操作失败");
    } finally { setBusy(false); }
  }

  if (view.tree.length === 0 && !view.free.humans.length && !view.free.agents.length) {
    return <section className="dashboard-view-panel" aria-label="空间组织架构">
      <header><div><h2>组织架构</h2><small>还没有团队与成员</small></div></header>
      <p className="dashboard-footnote">先创建团队，再把人和智能员工放进去。</p>
    </section>;
  }

  const freeMembers = [
    ...view.free.humans.map((item) => ({ ...item, type: "human" as const })),
    ...view.free.agents.map((item) => ({ ...item, type: "agent" as const })),
  ];

  return <section className="dashboard-view-panel" aria-label="空间组织架构">
    <header>
      <div>
        <h2>组织架构</h2>
        <small>{view.summary.teams} 个团队 · {view.summary.humans} 人 · {view.summary.agents} 个智能员工 · {view.summary.projects} 个项目</small>
      </div>
      <div className="dashboard-org-actions">
        {notice ? <span className="dashboard-footnote" role="status">{notice}</span> : null}
        {mayManage && spaceId ? <button type="button" className="dashboard-filter-button" disabled={busy} onClick={() => void mutate({ action: "create", spaceId, parentId: selected?.id ?? null, name: window.prompt("新团队名称") ?? "" })}>
          <Plus aria-hidden="true" className="size-4" />在{selected ? `「${selected.name}」下` : "顶层"}新建
        </button> : null}
        {mayManage && spaceId && selected ? <button type="button" className="dashboard-filter-button" disabled={busy} onClick={() => void mutate({ action: "delete", spaceId, id: selected.id })}>
          <Trash2 aria-hidden="true" className="size-4" />删除当前团队
        </button> : null}
      </div>
    </header>
    <div className="dashboard-org-grid">
      <nav aria-label="团队树" className="dashboard-org-tree">
        {view.tree.map((node) => <TreeNode key={node.id} node={node} depth={0}
          selectedId={memberKey ? null : selected?.id ?? null}
          activeMemberKey={memberKey}
          onSelectTeam={(id) => { setSelectedId(id); setMemberKey(null); }}
          onSelectMember={(key) => { setMemberKey(key); setSelectedId(null); }} />)}
        {/* 未分组置底：还没安排进团队的成员，重要性低于团队，且可折叠。 */}
        {freeMembers.length > 0 ? <section aria-label="未分组" className="dashboard-org-tree-group">
          <button type="button" className="dashboard-org-tree-group-label" aria-expanded={!freeCollapsed}
            aria-label={freeCollapsed ? "展开未分组" : "折叠未分组"}
            onClick={() => setFreeCollapsed((current) => !current)}>
            <TreeChevron collapsed={freeCollapsed} />
            未分组<em>{freeMembers.length}</em>
          </button>
          {freeCollapsed ? null : <ul>
            {freeMembers.map((member) => <li key={`free:${member.type}:${member.id}`}>
              <button type="button" className="dashboard-org-tree-item" data-type={member.type}
                aria-pressed={memberKey === `${member.type}:${member.id}`}
                onClick={() => { setMemberKey(`${member.type}:${member.id}`); setSelectedId(null); }}>
                {member.type === "human" ? <User aria-hidden="true" className="size-4" /> : <Bot aria-hidden="true" className="size-4" />}
                <span>{member.name}</span><em>{member.type === "human" ? "人" : "智能员工"}</em>
              </button>
            </li>)}
          </ul>}
        </section> : null}
      </nav>
      <div className="dashboard-org-detail">
        {profile ? (profile.type === "agent"
          ? <AgentConfigPanel profile={profile} modelOptions={modelOptions} />
          : <section aria-label="成员详情" className="dashboard-org-profile">
            <header>
              <div>
                <h3>{profile.name}</h3>
                <small>人 · 属于 {profile.teams.length} 个团队 · 关联 {profile.projects.length} 个项目</small>
              </div>
              <button type="button" className="dashboard-filter-button" onClick={() => setMemberKey(null)}>返回</button>
            </header>
            <section aria-label="所属团队">
              <h4><UsersRound aria-hidden="true" className="size-4" />所属团队</h4>
              {profile.teams.length === 0
                ? <p className="dashboard-footnote">该成员尚未加入任何团队。</p>
                : <ul className="dashboard-org-projects">{profile.teams.map((team) => <li key={team.id}>{team.path}</li>)}</ul>}
            </section>
            <section aria-label="关联项目">
              <h4><FolderOpen aria-hidden="true" className="size-4" />关联项目</h4>
              {profile.projects.length === 0
                ? <p className="dashboard-footnote">该成员所属团队还没有关联项目。</p>
                : <ul className="dashboard-org-projects">{profile.projects.map((project) => <li key={project.id}>
                  {projectBase ? <a href={`${projectBase}/${encodeURIComponent(project.id)}`}>{project.name}</a> : project.name}
                  <em>{project.teamName}</em>
                </li>)}</ul>}
            </section>
          </section>
        ) : selected ? <section aria-label="团队项目">
          <header><div><h3>{selected.name}</h3><small>第 {selected.depth + 1} 层 · {selected.projectCount} 个项目</small></div></header>
          {/* 点团队只看它关联的项目：成员已经在左侧树里了。 */}
          <h4><FolderOpen aria-hidden="true" className="size-4" />项目</h4>
          {selected.projectNames.length === 0
            ? <p className="dashboard-footnote">该团队还没有项目。</p>
            : <ul className="dashboard-org-projects">{selected.projectNames.map((name, position) => {
              const projectId = selected.projectIds[position];
              return <li key={name}>{projectBase && projectId ? <a href={`${projectBase}/${encodeURIComponent(projectId)}`}>{name}</a> : name}</li>;
            })}</ul>}
        </section> : null}
      </div>
    </div>
    {view.unassignedProjects.length ? <section aria-label="未归属项目" className="dashboard-org-free">
      <h4>未归属任何团队的项目</h4>
      <ul>{view.unassignedProjects.map((project) => <li key={project.id}>
        {projectBase ? <a href={`${projectBase}/${encodeURIComponent(project.id)}`}>{project.name}</a> : project.name}
      </li>)}</ul>
    </section> : null}
  </section>;
}

/** 智能员工的执行配置：provider、默认模型、能力。 */
function AgentConfigPanel({ profile, modelOptions }: {
  profile: MemberProfile;
  modelOptions: readonly string[];
}) {
  const config = profile.agentConfig;
  const [model, setModel] = useState(config?.model ?? "");
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  async function save(nextModel: string) {
    setSaving(true); setNotice("");
    try {
      const response = await fetch("/api/agent-profiles", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "update-model", commandId: crypto.randomUUID(), profileId: profile.id, model: nextModel.trim() || null }),
      });
      const payload = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || payload.ok !== true) throw new Error(payload.error ?? "保存失败");
      setNotice("已保存");
    } catch (reason) {
      setNotice(reason instanceof Error ? reason.message : "保存失败");
    } finally { setSaving(false); }
  }
  return <section aria-label="执行配置" className="dashboard-org-profile">
    <header>
      <div><h3>{profile.name}</h3><small>智能员工 · 执行配置</small></div>
    </header>
    <section aria-label="基础配置">
      <h4>执行提供方</h4>
      <p>{config?.provider ?? "未配置"}</p>
    </section>
    <section aria-label="默认模型">
      <h4>默认模型</h4>
      <p className="dashboard-footnote">智能员工的默认模型；团队角色若配置了模型优先级，会按角色覆盖。</p>
      <div className="dashboard-org-model-row">
        {modelOptions.length > 0 ? <select aria-label="默认模型" value={model} onChange={(event) => setModel(event.target.value)}>
          <option value="">不指定（回退团队默认）</option>
          {modelOptions.map((option) => <option key={option} value={option}>{option}</option>)}
        </select> : <input aria-label="默认模型" value={model} maxLength={191} placeholder="例如 deepseek-v4.1-flash"
          onChange={(event) => setModel(event.target.value)} />}
        <button type="button" className="dashboard-filter-button" disabled={saving} onClick={() => void save(model)}>保存</button>
        {notice ? <span className="dashboard-footnote" role="status">{notice}</span> : null}
      </div>
    </section>
    <section aria-label="能力">
      <h4>能力</h4>
      {config?.capabilities?.length
        ? <ul className="dashboard-org-projects">{config.capabilities.map((item) => <li key={item}>{item}</li>)}</ul>
        : <p className="dashboard-footnote">未声明额外能力。</p>}
    </section>
  </section>;
}

/** 树里统一的折叠箭头：团队与未分组共用，尺寸与旋转一致。 */
function TreeChevron({ collapsed }: { collapsed: boolean }) {
  return <ChevronRight aria-hidden="true" className="dashboard-org-tree-chevron" data-collapsed={collapsed} />;
}

function TreeNode({ node, depth, selectedId, activeMemberKey, onSelectTeam, onSelectMember }: {
  node: ReturnType<typeof flatten>[number];
  depth: number;
  selectedId: string | null;
  activeMemberKey: string | null;
  onSelectTeam: (id: string) => void;
  onSelectMember: (key: string) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const hasChildren = node.members.length > 0 || node.children.length > 0;
  return <div className="dashboard-org-tree-node" data-depth={depth}>
    <div className="dashboard-org-tree-row">
      {/* 折叠控件与未分组共用 TreeChevron，避免两处箭头渲染不一致。 */}
      {hasChildren ? <button type="button" className="dashboard-org-tree-toggle"
        aria-expanded={!collapsed} aria-label={collapsed ? "展开团队成员" : "折叠团队成员"}
        onClick={() => setCollapsed((current) => !current)}>
        <TreeChevron collapsed={collapsed} />
      </button> : <span className="dashboard-org-tree-toggle-spacer" aria-hidden="true" />}
      <button type="button" className="dashboard-org-tree-item" aria-pressed={selectedId === node.id}
        style={{ paddingLeft: 6 + depth * 16 }} onClick={() => onSelectTeam(node.id)}>
        <UsersRound aria-hidden="true" className="size-4" />
        <span>{node.name}</span><em>{node.projectCount} 个项目</em>
      </button>
    </div>
    {collapsed ? null : <>
      {/* 成员作为团队的子项直接挂在树里，不再只出现在右侧。 */}
      <ul className="dashboard-org-tree-members">
        {node.members.map((member) => {
          const key = `${member.type}:${member.id}`;
          return <li key={`${node.id}:${key}`}>
            <button type="button" className="dashboard-org-tree-item" data-type={member.type}
              aria-pressed={activeMemberKey === key}
              style={{ paddingLeft: 26 + depth * 16 }} onClick={() => onSelectMember(key)}>
              {member.type === "human" ? <User aria-hidden="true" className="size-4" /> : <Bot aria-hidden="true" className="size-4" />}
              <span>{member.name}</span><em>{member.type === "human" ? "人" : "智能员工"}</em>
            </button>
          </li>;
        })}
      </ul>
      {node.children.map((child) => <TreeNode key={child.id} node={child} depth={depth + 1}
        selectedId={selectedId} activeMemberKey={activeMemberKey}
        onSelectTeam={onSelectTeam} onSelectMember={onSelectMember} />)}
    </>}
  </div>;
}

function flatten(nodes: readonly SpaceOrganizationView["tree"][number][]): SpaceOrganizationView["tree"] {
  const result: SpaceOrganizationView["tree"] = [];
  const walk = (list: readonly SpaceOrganizationView["tree"][number][]) => {
    for (const node of list) { result.push(node); walk(node.children); }
  };
  walk(nodes);
  return result;
}
