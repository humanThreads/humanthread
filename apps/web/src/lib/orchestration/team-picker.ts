import type { OrganizationTeamNode, SpaceOrganizationView } from "./space-organization-view";

export interface TeamPickerOption {
  /** Subject id (user id or agent profile id). */
  id: string;
  name: string;
  type: "human" | "agent";
  /** Team id the option came from; empty for free subjects. */
  teamId: string;
  /** Human readable tree path, e.g. "研发中心 / 前端组". */
  teamPath: string;
  /** True when the subject already holds a project membership or role binding. */
  disabled: boolean;
  /** True when the subject belongs to no team. */
  free: boolean;
}

const freePath = "未归属团队";

/**
 * Project pickers read the space organisation tree top-down, so a member can be
 * chosen by where they sit rather than from one flat list. A subject that sits
 * in several teams appears once per team unless deduped; already-added subjects
 * stay visible but disabled, which is clearer than silently dropping them.
 */
export function buildTeamPickerOptions(input: {
  view: SpaceOrganizationView;
  subjectType: "human" | "agent";
  alreadyInProject?: readonly string[];
  dedupe?: boolean;
  includeFree?: boolean;
}): TeamPickerOption[] {
  const taken = new Set(input.alreadyInProject ?? []);
  const options: TeamPickerOption[] = [];

  const walk = (node: OrganizationTeamNode, parents: string[]) => {
    const trail = [...parents, node.name];
    for (const member of node.members) {
      if (member.type !== input.subjectType) continue;
      options.push({
        id: member.id,
        name: member.name,
        type: member.type,
        teamId: node.id,
        teamPath: trail.join(" / "),
        disabled: taken.has(member.id),
        free: false,
      });
    }
    for (const child of node.children) walk(child, trail);
  };
  for (const root of input.view.tree) walk(root, []);

  if (input.includeFree) {
    const freeSubjects = input.subjectType === "human" ? input.view.free.humans : input.view.free.agents;
    for (const subject of freeSubjects) {
      options.push({
        id: subject.id,
        name: subject.name,
        type: input.subjectType,
        teamId: "",
        teamPath: freePath,
        disabled: taken.has(subject.id),
        free: true,
      });
    }
  }

  if (!input.dedupe) return options;
  const seen = new Set<string>();
  return options.filter((option) => {
    if (seen.has(option.id)) return false;
    seen.add(option.id);
    return true;
  });
}

/**
 * State the picker precondition instead of rendering an empty tree: a space with
 * no teams yet is a normal state, not a failure. The notice is required because
 * joining a team must never be read as granting project permissions.
 */
export function describeTeamPickerPrecondition(
  view: SpaceOrganizationView,
): { available: boolean; reason: string; notice?: string } {
  if (!view.summary.teams) {
    return { available: false, reason: "当前空间还没有团队；先在「团队 → 组织架构」建立团队，或直接添加单人。" };
  }
  return { available: true, reason: "", notice: "团队归属只表示组织关系，不会授予项目权限。" };
}
