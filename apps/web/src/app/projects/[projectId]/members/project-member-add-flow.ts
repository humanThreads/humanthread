export interface ProjectMemberAddFlowInput {
  candidateCount: number;
  alreadyInProjectCount: number;
  companyId: string | null;
  canManage: boolean;
}

export interface ProjectMemberAddFlow {
  canAdd: boolean;
  /** Why the add entry is unavailable, or an empty string when it is usable. */
  emptyReason: string;
}

/**
 * The dialog used to be a search box over an unfiltered list plus one select,
 * and an empty result was indistinguishable from a failure or from everyone
 * already being a member. Decide the entry state from facts instead.
 */
export function describeMemberAddFlow(input: ProjectMemberAddFlowInput): ProjectMemberAddFlow {
  if (!input.canManage) {
    return { canAdd: false, emptyReason: "只有项目负责人或维护者可以添加成员；你可以查看现有成员与角色。" };
  }
  if (!input.companyId) {
    return { canAdd: false, emptyReason: "个人空间项目只有所有者本人，不需要额外添加成员。" };
  }
  if (input.candidateCount === 0) {
    return {
      canAdd: false,
      emptyReason: input.alreadyInProjectCount > 0
        ? "公司成员都已在本项目中；如需调整角色，请直接在成员列表里修改。"
        : "没有可添加的公司成员；公司 owner / admin 已默认拥有项目访问权，其余人需先加入公司。",
    };
  }
  return { canAdd: true, emptyReason: "" };
}

/** Keep people who already hold a project membership out of the selectable list. */
export function planMemberAddBatch<T extends { id: string }>(input: {
  candidates: readonly T[];
  existing: readonly { userId: string }[];
}): { selectable: T[]; alreadyInProject: string[] } {
  const taken = new Set(input.existing.map((member) => member.userId));
  return {
    selectable: input.candidates.filter((candidate) => !taken.has(candidate.id)),
    alreadyInProject: input.candidates.filter((candidate) => taken.has(candidate.id)).map((candidate) => candidate.id),
  };
}

export interface CandidateTeamGroup<T> {
  teamPath: string;
  candidates: T[];
}

/**
 * Group candidates by their space-team path so the picker mirrors the
 * organisation tree. People in no team fall into a labelled group instead of
 * disappearing, because membership is optional.
 */
export function groupCandidatesByTeam<T extends { teams?: readonly { teamPath: string }[] | undefined }>(
  candidates: readonly T[],
): CandidateTeamGroup<T>[] {
  const groups = new Map<string, T[]>();
  for (const candidate of candidates) {
    const paths = candidate.teams?.length ? candidate.teams.map((team) => team.teamPath) : ["未归属团队"];
    // A subject in several teams shows under each, which keeps the tree readable.
    for (const path of paths) {
      const list = groups.get(path) ?? [];
      list.push(candidate);
      groups.set(path, list);
    }
  }
  return [...groups.entries()]
    .sort((a, b) => (a[0] === "未归属团队" ? 1 : b[0] === "未归属团队" ? -1 : a[0].localeCompare(b[0], "zh-CN")))
    .map(([teamPath, list]) => ({ teamPath, candidates: list }));
}
