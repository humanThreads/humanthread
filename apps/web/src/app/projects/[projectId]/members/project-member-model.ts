export const PROJECT_MEMBER_ROLE_LABELS: Record<string, string> = {
  owner: "负责人",
  manager: "项目经理",
  maintainer: "维护者",
  contributor: "协作成员",
  member: "成员",
  viewer: "只读成员",
};

export function projectMemberRoleLabel(role: string): string {
  return PROJECT_MEMBER_ROLE_LABELS[role] ?? role;
}

/** Roles that may be granted from the member dialog. `owner` is deliberately
 *  absent: ownership is created with the project and cannot be handed out by
 *  this dialog. */
export const ASSIGNABLE_PROJECT_MEMBER_ROLES = ["maintainer", "contributor", "viewer"] as const;
export type AssignableProjectMemberRole = (typeof ASSIGNABLE_PROJECT_MEMBER_ROLES)[number];

export function isAssignableProjectMemberRole(value: string): value is AssignableProjectMemberRole {
  return (ASSIGNABLE_PROJECT_MEMBER_ROLES as readonly string[]).includes(value);
}

/** Owner memberships are not removable here; a project must always keep its
 *  owner, and ownership transfer is a separate decision. */
export function canRemoveProjectMember(role: string): boolean {
  return role !== "owner";
}

/** Company owners/admins always have effective project access, so the roster
 *  copy has to say that when a project lives in a company space. */
export function projectMemberRosterNote(companyId: string | null): string {
  return companyId
    ? "公司 owner / admin 始终可访问公司内全部项目，不依赖项目成员关系。"
    : "个人空间项目只有所有者本人，不需要额外成员。";
}

export interface ProjectMemberCandidate {
  id: string;
  name: string;
  email: string | null;
  /** Space-team paths the person belongs to; empty means not in any team. */
  teams?: readonly { teamId: string; teamPath: string }[];
}
