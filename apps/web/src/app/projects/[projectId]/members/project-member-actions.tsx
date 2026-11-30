"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { Building2, Plus, Search, UserPlus, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { WorkbenchButton } from "../../../components/workbench-ui";
import { describeMemberAddFlow, groupCandidatesByTeam, planMemberAddBatch } from "./project-member-add-flow";
import {
  ASSIGNABLE_PROJECT_MEMBER_ROLES,
  projectMemberRoleLabel,
  type ProjectMemberCandidate,
} from "./project-member-model";

/** Page-level member actions. The reviewed workbench keeps section headers to
 *  title + metadata only, so creation and cross-scope navigation live in the
 *  page header where every other menu puts them. */
export function ProjectMemberActions({
  projectId,
  projectName,
  companyId,
  canManage,
  spaceMemberHref,
  existingMemberIds = [],
}: {
  projectId: string;
  projectName: string;
  companyId: string | null;
  canManage: boolean;
  spaceMemberHref: string | null;
  existingMemberIds?: readonly string[];
}) {
  const router = useRouter();
  const [addOpen, setAddOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [candidates, setCandidates] = useState<ProjectMemberCandidate[]>([]);
  const [candidateState, setCandidateState] = useState<"idle" | "loading" | "error">("idle");
  const [selectedUserId, setSelectedUserId] = useState("");
  const [role, setRole] = useState<string>("contributor");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const flow = describeMemberAddFlow({ candidateCount: candidates.length, alreadyInProjectCount: existingMemberIds.length, companyId, canManage });
  const { selectable } = planMemberAddBatch({ candidates, existing: existingMemberIds.map((userId) => ({ userId })) });
  const grouped = groupCandidatesByTeam(selectable);
  const manage = canManage && Boolean(companyId);
  const showAdd = canManage && Boolean(companyId) && (flow.canAdd || candidates.length === 0);

  useEffect(() => {
    if (!addOpen) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setCandidateState("loading");
      void fetch(`/api/projects/${encodeURIComponent(projectId)}/members/candidates?q=${encodeURIComponent(query.trim())}`, { signal: controller.signal })
        .then(async (response) => {
          const body = await response.json() as { ok?: boolean; candidates?: ProjectMemberCandidate[]; error?: string };
          if (!response.ok || !body.ok) throw new Error(body.error ?? "成员候选加载失败");
          setCandidates(body.candidates ?? []);
          setCandidateState("idle");
        })
        .catch((cause: unknown) => {
          if (cause instanceof DOMException && cause.name === "AbortError") return;
          setCandidates([]);
          setCandidateState("error");
          setError(cause instanceof Error ? cause.message : "成员候选加载失败");
        });
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [addOpen, projectId, query]);

  function openAdd() {
    setQuery("");
    setCandidates([]);
    setSelectedUserId("");
    setRole("contributor");
    setError(null);
    setAddOpen(true);
  }

  async function submitAdd(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedUserId || pending) return;
    setPending(true);
    setError(null);
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/members`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: { type: "add", userId: selectedUserId, role } }),
      });
      const body = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || !body.ok) throw new Error(body.error ?? "添加项目成员失败");
      setAddOpen(false);
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "添加项目成员失败");
    } finally {
      setPending(false);
    }
  }

  return <>
    {showAdd ? <WorkbenchButton type="button" size="small" variant="primary" onClick={openAdd}><UserPlus size={14} aria-hidden="true" />添加成员</WorkbenchButton> : null}
    {!showAdd && canManage && Boolean(companyId) ? <span className="dashboard-footnote">{flow.emptyReason}</span> : null}
    {spaceMemberHref ? <Link className="dashboard-secondary-button" href={spaceMemberHref}><Building2 size={14} aria-hidden="true" />空间成员</Link> : null}

    <Dialog.Root open={addOpen} onOpenChange={(next) => { if (!pending) setAddOpen(next); }}>
      <Dialog.Portal>
        <div className="ht-dashboard dashboard-modal-layer">
          <div className="dashboard-modal">
            <Dialog.Overlay className="dashboard-modal__backdrop" />
            <Dialog.Content className="dashboard-modal__panel">
              <header>
                <div>
                  <Dialog.Description asChild><small>项目成员 · {projectName}</small></Dialog.Description>
                  <Dialog.Title asChild><h2>添加成员</h2></Dialog.Title>
                </div>
                <Dialog.Close className="dashboard-icon-button" aria-label="关闭添加成员"><X aria-hidden="true" size={15} /></Dialog.Close>
              </header>
              <form className="dashboard-modal__body" onSubmit={(event) => void submitAdd(event)}>
                <label className="dashboard-field dashboard-field--search">
                  <Search aria-hidden="true" />
                  <input type="search" value={query} onChange={(event) => setQuery(event.currentTarget.value)} placeholder="搜索公司成员姓名或邮箱" aria-label="搜索候选成员" />
                </label>
                <p className="dashboard-footnote">先搜索并选中一个人，再选角色提交；列出的都是尚未加入本项目的人。</p>
                <div className="dashboard-detail-list dashboard-project-member-candidates" aria-live="polite">
                  {candidateState === "loading" ? <p className="dashboard-footnote">正在加载公司成员…</p> : candidateState === "error" ? <p className="dashboard-footnote">成员加载失败，可修改关键词重试。</p> : selectable.length === 0 ? <p className="dashboard-footnote">{candidates.length === 0 ? flow.emptyReason : "搜索到的人都已经在本项目中。"}</p> : grouped.map((group) => <div key={group.teamPath} className="dashboard-project-member-group">
                    <p className="dashboard-project-member-group__title">{group.teamPath}</p>
                    {group.candidates.map((candidate) => <button
                      key={candidate.id}
                      type="button"
                      className={selectedUserId === candidate.id ? "dashboard-project-member-candidate is-active" : "dashboard-project-member-candidate"}
                      aria-pressed={selectedUserId === candidate.id}
                      onClick={() => setSelectedUserId(candidate.id)}
                    >
                      <span className="dashboard-avatar" aria-hidden="true">{candidate.name.slice(0, 1).toUpperCase()}</span>
                      <span><strong>{candidate.name}</strong><small>{candidate.email ?? "未绑定邮箱"}</small></span>
                    </button>)}
                  </div>)}
                </div>
                <label className="dashboard-detail-field">
                  <small>项目角色</small>
                  <select aria-label="项目角色" value={role} onChange={(event) => setRole(event.currentTarget.value)}>
                    {ASSIGNABLE_PROJECT_MEMBER_ROLES.map((option) => <option key={option} value={option}>{projectMemberRoleLabel(option)}</option>)}
                  </select>
                </label>
                <p className="dashboard-modal__note">维护者可管理项目配置与成员，协作成员可写入项目，只读成员仅查看。负责人由项目创建时确定，不在此处授予。</p>
                {error ? <p role="alert" className="dashboard-footnote">{error}</p> : null}
                <footer className="dashboard-modal__footer">
                  <WorkbenchButton type="button" variant="ghost" disabled={pending} onClick={() => setAddOpen(false)}>取消</WorkbenchButton>
                  <WorkbenchButton type="submit" variant="primary" disabled={!selectedUserId || pending}><Plus size={14} aria-hidden="true" />{pending ? "添加中" : "添加成员"}</WorkbenchButton>
                </footer>
              </form>
            </Dialog.Content>
          </div>
        </div>
      </Dialog.Portal>
    </Dialog.Root>
  </>;
}
