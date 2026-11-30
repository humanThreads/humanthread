"use client";

import { Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { DangerConfirmDialog } from "../../../components/settings-dialog";
import { StatusPill } from "../../../components/workbench-ui";
import {
  canRemoveProjectMember,
  projectMemberRoleLabel,
  projectMemberRosterNote,
} from "./project-member-model";

export interface ProjectMemberRosterItem {
  membershipId: string;
  userId: string;
  name: string;
  email: string | null;
  role: string;
  joinedLabel: string;
  lastSeenLabel: string;
}

/** The section body is the roster only. Creation and cross-scope navigation are
 *  page-level actions, so the section header stays title + metadata. */
export function ProjectMemberRoster({
  projectId,
  projectName,
  companyId,
  canManage,
  spaceLabel,
  members,
}: {
  projectId: string;
  projectName: string;
  companyId: string | null;
  canManage: boolean;
  spaceLabel: string;
  members: ProjectMemberRosterItem[];
}) {
  const router = useRouter();
  const manage = canManage && Boolean(companyId);

  async function removeMember(membershipId: string) {
    const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/members`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: { type: "remove", membershipId } }),
    });
    const body = await response.json() as { ok?: boolean; error?: string };
    if (!response.ok || !body.ok) throw new Error(body.error ?? "移除项目成员失败");
    router.refresh();
  }

  return <>
    <header>
      <div><strong>项目成员</strong><small>{members.length} 人 · 仅作用于 {projectName}</small></div>
    </header>
    <p className="dashboard-detail-lead">{spaceLabel} 汇总多个项目，每个项目各自维护成员；{projectMemberRosterNote(companyId)}</p>
    {members.length === 0 ? <p className="dashboard-footnote">当前项目没有有效的成员关系。</p> : <div className="dashboard-project-member-list" role="list" aria-label="项目成员列表">
      {members.map((member) => <div key={member.membershipId} className={`dashboard-project-member${manage && canRemoveProjectMember(member.role) ? " dashboard-project-member--manageable" : ""}`} role="listitem">
        <span className="dashboard-avatar" aria-hidden="true">{member.name.slice(0, 1).toUpperCase()}</span>
        <span className="dashboard-project-member__body">
          <span className="dashboard-project-member__head">
            <strong>{member.name}</strong>
            <StatusPill tone={member.role === "viewer" ? "default" : "blue"}>{projectMemberRoleLabel(member.role)}</StatusPill>
          </span>
          <small>{member.email ?? "未绑定邮箱"}</small>
        </span>
        <span className="dashboard-project-member__meta">
          <span><small>加入</small><strong>{member.joinedLabel}</strong></span>
          <span><small>最近活跃</small><strong>{member.lastSeenLabel}</strong></span>
        </span>
        {manage && canRemoveProjectMember(member.role) ? <DangerConfirmDialog
          triggerLabel="移除"
          triggerIcon={<Trash2 size={13} aria-hidden="true" />}
          triggerSize="small"
          triggerAppearance="dashboard-icon-button dashboard-icon-button--danger"
          title={`移除 ${member.name}`}
          description={`移除后 ${member.name} 将失去 ${projectName} 的访问权限；公司成员关系不受影响。`}
          actionLabel="确认移除"
          onConfirm={() => removeMember(member.membershipId)}
        /> : null}
      </div>)}
    </div>}
  </>;
}
