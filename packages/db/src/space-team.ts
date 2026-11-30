import { createHash } from "node:crypto";

/**
 * Space teams are the organisation layer inside one Space: teams form a tree,
 * and humans as well as agent profiles can belong to more than one team.
 *
 * Everything here is pure so the tree rules can be tested without a database.
 * Identifiers follow the repository rule: lowercase md5, exactly 32 chars.
 */

const digestPattern = /^[a-f0-9]{32}$/u;

export type SpaceTeamSubjectType = "human" | "agent";

function digest(kind: string, parts: readonly string[]): string {
  return createHash("md5").update([kind, ...parts].join("\0")).digest("hex");
}

/** Stable id for a team inside one space. Renaming or moving a team re-derives it. */
export function createSpaceTeamId(spaceId: string, parentId: string | null, name: string): string {
  return digest("humanthread.space-team", [spaceId, parentId ?? "", normalizeSpaceTeamName(name)]);
}

/** Stable id for one subject's membership row in one team. */
export function createSpaceTeamMembershipId(teamId: string, subjectType: SpaceTeamSubjectType, subjectId: string): string {
  return digest("humanthread.space-team-membership", [teamId, subjectType, subjectId]);
}

/**
 * A subject key ignores the team on purpose: the same person or agent has one
 * key across teams, so "which teams is this subject in" is a single indexed
 * lookup. The key mirrors smartTeamIdentityDigest so both layers agree.
 */
export function spaceTeamSubjectKey(subjectType: SpaceTeamSubjectType, subjectId: string): string {
  if (subjectType !== "human" && subjectType !== "agent") {
    throw new Error(`unsupported subject type: ${String(subjectType)}`);
  }
  return createHash("md5").update(`humanthread.smart-team.${subjectType}\0${subjectId}`).digest("hex");
}

/** Trim and collapse inner whitespace so " 研发  中心 " and "研发 中心" are one team. */
export function normalizeSpaceTeamName(name: string): string {
  return name.trim().replace(/\s+/gu, " ");
}

/**
 * Materialised path of a node, e.g. "/<root>/<child>/". Storing it lets a
 * subtree be fetched with a single prefix match instead of a recursive query.
 */
export function buildSpaceTeamPath(parentPath: string | null, teamId: string): string {
  if (!digestPattern.test(teamId)) throw new Error("invalid space team id");
  const prefix = parentPath === null ? "/" : normalizeSpaceTeamPath(parentPath);
  return `${prefix}${teamId}/`;
}

/** Depth is derived from the path, so it can never disagree with the tree. */
export function spaceTeamDepth(path: string): number {
  const normalized = normalizeSpaceTeamPath(path);
  return normalized.split("/").filter(Boolean).length - 1;
}

function normalizeSpaceTeamPath(path: string): string {
  const segments = path.split("/").filter(Boolean);
  for (const segment of segments) {
    if (!digestPattern.test(segment)) throw new Error("invalid space team path");
  }
  return segments.length ? `/${segments.join("/")}/` : "/";
}

/**
 * Moving a team under itself or one of its own descendants would detach the
 * subtree from the root, so the write path must reject it before touching rows.
 */
export function wouldCreateTreeCycle(input: { movingPath: string; targetParentPath: string | null }): boolean {
  const moving = normalizeSpaceTeamPath(input.movingPath);
  if (input.targetParentPath === null) return false;
  const target = normalizeSpaceTeamPath(input.targetParentPath);
  return target === moving || target.startsWith(moving);
}

/** All descendants of a node share its path prefix; the node itself included. */
export function isDescendantPath(path: string, ancestorPath: string): boolean {
  const ancestor = normalizeSpaceTeamPath(ancestorPath);
  return normalizeSpaceTeamPath(path).startsWith(ancestor);
}
