import { resolveSmartTeamPermission } from "./smart-team-project";

export interface IndustryTemplateProject {
  projectId: string;
  projectName: string;
  mayManage: boolean;
  reason: string;
}

/**
 * Industry templates on the first-level template menu can only create a draft
 * inside a project the user can manage. Pick the first such project instead of
 * guessing, and state the requirement when there is none — a template must never
 * appear usable while no project can hold the resulting draft.
 */
export async function resolveIndustryTemplateProject<T extends { id: string; name: string }>(input: {
  projects: readonly T[];
  userId: string;
  templates: readonly unknown[];
  resolvePermission?: (actor: { projectId: string; userId: string }) => Promise<"manage" | "read" | null>;
}): Promise<IndustryTemplateProject> {
  const resolvePermission = input.resolvePermission ?? resolveSmartTeamPermission;
  const empty = (reason: string): IndustryTemplateProject => ({ projectId: "", projectName: "", mayManage: false, reason });
  if (!input.templates.length) return empty("当前没有可用的行业团队模板。");
  if (!input.projects.length) return empty("当前空间没有可访问项目，无法用模板建团队。");
  for (const project of input.projects) {
    const permission = await resolvePermission({ projectId: project.id, userId: input.userId });
    if (permission === "manage") return { projectId: project.id, projectName: project.name, mayManage: true, reason: "" };
  }
  const first = input.projects[0]!;
  return { projectId: first.id, projectName: first.name, mayManage: false, reason: "你在当前空间没有可管理项目，模板只能预览，不能建团队。" };
}
