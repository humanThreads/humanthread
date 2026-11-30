import { resolveSmartTeamPermission } from "./smart-team-project";

export interface SmartTeamEntryActions {
  /** Whether a usable create entry can be shown. */
  showCreate: boolean;
  createHref: string;
  /** Copy shown when the user has no team yet. */
  emptyHint: string;
  /** Where AI staff get added, so the entry does not dead-end. */
  aiStaffHint: string;
  /** Copy shown when the user may not create a team here. */
  blockedHint: string;
}

/**
 * The first-level Team entry used to show only a team list and a project list,
 * so a user could not tell how to create a team or how to add AI staff. Keep the
 * copy and the create target in one tested place instead of hard-coding it in JSX.
 *
 * Creating a team needs a manage-able project, so the create entry points at the
 * first-level template menu (where templates live) and states the project need.
 */
export function describeSmartTeamActions(input: {
  teamCount: number;
  mayManageAnyProject: boolean;
  createProjectId: string | null;
}): SmartTeamEntryActions {
  const canCreate = input.mayManageAnyProject && Boolean(input.createProjectId);
  return {
    showCreate: canCreate,
    createHref: "/templates#industry-team-templates",
    emptyHint: canCreate
      ? "还没有团队。到「模板 → 行业团队模板」选一个模板或「新建团队」，草稿会建在你可管理的项目里，发布后才能派发。"
      : "还没有团队。创建团队需要至少一个你可管理的项目，请联系项目负责人授予权限。",
    aiStaffHint: "AI 员工在「团队 → 成员与角色 → 添加智能体」里绑定；人负责决策与验收，智能体负责执行与产出。",
    blockedHint: "创建团队需要项目负责人或维护者权限；当前没有可管理项目，模板只能预览。",
  };
}

/** Pick the project a new team draft may be created in; never guess a project the user cannot manage. */
export async function resolveSmartTeamCreateTarget(input: {
  projects: readonly { id: string; name: string }[];
  userId: string;
  resolvePermission?: (actor: { projectId: string; userId: string }) => Promise<"manage" | "read" | null>;
}): Promise<string | null> {
  const resolvePermission = input.resolvePermission ?? resolveSmartTeamPermission;
  if (!input.projects.length) return null;
  for (const project of input.projects) {
    const permission = await resolvePermission({ projectId: project.id, userId: input.userId });
    if (permission === "manage") return project.id;
  }
  return null;
}
