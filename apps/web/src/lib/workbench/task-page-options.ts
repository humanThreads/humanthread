import { getWorkbenchProjects } from "./workbench-projects";
import { getWorkbenchCompanyMembers } from "./workbench-settings";
import { listTaskLabelDefinitions } from "../tasks/task-settings";

type Scope = { companyId?: string; ownerType?: "company" | "personal" };

/** 必须在页面请求内创建，用户及scope绑定在闭包中，不做跨请求缓存。 */
export function createTaskPageOptionsLoader(userId: string, deps = { getWorkbenchProjects, getWorkbenchCompanyMembers, listTaskLabelDefinitions }) {
  const projects = new Map<string, ReturnType<typeof getWorkbenchProjects>>();
  const members = new Map<string, ReturnType<typeof getWorkbenchCompanyMembers>>();
  const labels = new Map<string, ReturnType<typeof listTaskLabelDefinitions>>();
  return {
    projects(scope: Scope) {
      const key = JSON.stringify([scope.companyId ?? null, scope.ownerType ?? null]);
      if (!projects.has(key)) projects.set(key, deps.getWorkbenchProjects({ userId, ...scope }));
      return projects.get(key)!;
    },
    members(companyId: string) {
      if (!members.has(companyId)) members.set(companyId, deps.getWorkbenchCompanyMembers({ userId, companyId }));
      return members.get(companyId)!;
    },
    labels(spaceId: string) {
      if (!labels.has(spaceId)) labels.set(spaceId, deps.listTaskLabelDefinitions({ userId, spaceId }));
      return labels.get(spaceId)!;
    },
  };
}
