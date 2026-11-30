import type { ChatMessageMentions } from "@humanthread/orchestration-core";

/**
 * 把会话消息里的 @ 翻译成对会话的增量操作。
 *
 * 设计：@ 是统一入口——@任务把会话关联到任务，@团队把该团队智能成员
 * 拉进会话。可反复追加，因此多任务、多团队能共存。
 */
export interface AtActions {
  /** 需要关联到本会话的任务 id。 */
  linkTaskIds: string[];
  /** 需要把成员加入本会话的团队 id。 */
  joinTeamIds: string[];
}

export function resolveAtActions(mentions: ChatMessageMentions | null | undefined): AtActions {
  const tasks = new Set<string>();
  const teams = new Set<string>();
  for (const task of mentions?.tasks ?? []) {
    if (typeof task.id === "string" && task.id.trim()) tasks.add(task.id.trim());
  }
  for (const team of mentions?.teams ?? []) {
    if (typeof team.id === "string" && team.id.trim()) teams.add(team.id.trim());
  }
  return { linkTaskIds: [...tasks], joinTeamIds: [...teams] };
}
