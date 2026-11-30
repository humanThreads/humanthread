import {
  buildSpaceTeamPath,
  createSpaceTeamId,
  normalizeSpaceTeamName,
  spaceTeamDepth,
  wouldCreateTreeCycle,
} from "@humanthread/db";

export interface SpaceTeamCommandStore {
  findById(input: { spaceId: string; id: string }): Promise<{ id: string; parentId: string | null; name: string; path: string; depth: number } | null>;
  findByParentAndName(input: { spaceId: string; parentId: string | null; name: string }): Promise<{ id: string } | null>;
  insert(row: { id: string; spaceId: string; parentId: string | null; name: string; path: string; depth: number; status: string }): Promise<void>;
  updateSubtreePathPrefix(input: { spaceId: string; fromPrefix: string; toPrefix: string }): Promise<void>;
  updateParent(input: { spaceId: string; id: string; parentId: string | null; path: string }): Promise<void>;
  deleteById(input: { spaceId: string; id: string }): Promise<boolean>;
  countChildren(input: { spaceId: string; id: string }): Promise<number>;
  countMembers(input: { spaceId: string; teamId: string }): Promise<number>;
  countProjects(input: { spaceId: string; teamId: string }): Promise<number>;
}

const maxNameLength = 191;

/**
 * Write operations for the organisation tree. Validation mirrors the service
 * layer in @humanthread/db but runs against an injectable store so the HTTP
 * handlers stay thin and the rules stay testable.
 */
export async function createSpaceTeamCommand(
  input: { spaceId: string; parentId: string | null; name: string; actorUserId: string },
  store: SpaceTeamCommandStore,
) {
  const name = normalizeSpaceTeamName(input.name);
  if (!name) throw new Error("space team name is required");
  if (name.length > maxNameLength) throw new Error("space team name is too long");

  let parentPath: string | null = null;
  if (input.parentId) {
    const parent = await store.findById({ spaceId: input.spaceId, id: input.parentId });
    if (!parent) throw new Error("parent team not found");
    parentPath = parent.path;
  }
  if (await store.findByParentAndName({ spaceId: input.spaceId, parentId: input.parentId, name })) {
    throw new Error("space team already exists under this parent");
  }

  const id = createSpaceTeamId(input.spaceId, input.parentId, name);
  const path = buildSpaceTeamPath(parentPath, id);
  const row = { id, spaceId: input.spaceId, parentId: input.parentId, name, path, depth: spaceTeamDepth(path), status: "active" };
  await store.insert(row);
  return row;
}

export async function moveSpaceTeamCommand(
  input: { spaceId: string; id: string; newParentId: string | null },
  store: SpaceTeamCommandStore,
) {
  const team = await store.findById({ spaceId: input.spaceId, id: input.id });
  if (!team) throw new Error("space team not found");
  if (input.newParentId === team.parentId) return team;

  let parentPath: string | null = null;
  if (input.newParentId) {
    const parent = await store.findById({ spaceId: input.spaceId, id: input.newParentId });
    if (!parent) throw new Error("parent team not found");
    if (parent.id === team.id || wouldCreateTreeCycle({ movingPath: team.path, targetParentPath: parent.path })) {
      throw new Error("space team move would create a cycle");
    }
    parentPath = parent.path;
  }

  const newPath = buildSpaceTeamPath(parentPath, team.id);
  const clash = await store.findByParentAndName({ spaceId: input.spaceId, parentId: input.newParentId, name: team.name });
  if (clash && clash.id !== team.id) throw new Error("space team already exists under this parent");

  await store.updateSubtreePathPrefix({ spaceId: input.spaceId, fromPrefix: team.path, toPrefix: newPath });
  await store.updateParent({ spaceId: input.spaceId, id: team.id, parentId: input.newParentId, path: newPath });
  return { ...team, parentId: input.newParentId, path: newPath, depth: spaceTeamDepth(newPath) };
}

/**
 * Deleting a team must not orphan anything: refuse while it still has child
 * teams, members or projects, and say which one blocks it.
 */
export async function deleteSpaceTeamCommand(
  input: { spaceId: string; id: string },
  store: SpaceTeamCommandStore,
) {
  const team = await store.findById({ spaceId: input.spaceId, id: input.id });
  if (!team) throw new Error("space team not found");
  if (await store.countChildren({ spaceId: input.spaceId, id: team.id })) {
    throw new Error("该团队还有子团队，请先移动或删除子团队");
  }
  if (await store.countMembers({ spaceId: input.spaceId, teamId: team.id })) {
    throw new Error("该团队还有成员，请先移除成员归属");
  }
  if (await store.countProjects({ spaceId: input.spaceId, teamId: team.id })) {
    throw new Error("该团队仍被项目引用，请先把项目迁到其他团队");
  }
  await store.deleteById({ spaceId: input.spaceId, id: team.id });
}
