import {
  buildSpaceTeamPath,
  createSpaceTeamId,
  normalizeSpaceTeamName,
  spaceTeamDepth,
  wouldCreateTreeCycle,
} from "./space-team";

export interface SpaceTeamRecord {
  id: string;
  spaceId: string;
  parentId: string | null;
  name: string;
  path: string;
  depth: number;
  status: string;
}

export interface SpaceTeamNode extends SpaceTeamRecord {
  children: SpaceTeamNode[];
}

/**
 * Storage seam. The pure tree rules live in space-team.ts; this interface keeps
 * the database shape out of them so the rules stay testable and the Prisma
 * adapter stays the only place that knows about tables.
 */
export interface SpaceTeamStore {
  listBySpace(spaceId: string): Promise<SpaceTeamRecord[]>;
  findById(spaceId: string, id: string): Promise<SpaceTeamRecord | null>;
  findByParentAndName(spaceId: string, parentId: string | null, name: string): Promise<SpaceTeamRecord | null>;
  insert(row: SpaceTeamRecord): Promise<void>;
  updateSubtreePathPrefix(input: { spaceId: string; fromPrefix: string; toPrefix: string }): Promise<void>;
  updateParent(input: { spaceId: string; id: string; parentId: string | null; path: string }): Promise<void>;
}

const maxNameLength = 191;

export async function createSpaceTeamTree(
  input: { spaceId: string; parentId: string | null; name: string },
  store: SpaceTeamStore,
): Promise<SpaceTeamRecord> {
  const name = normalizeSpaceTeamName(input.name);
  if (!name) throw new Error("space team name is required");
  if (name.length > maxNameLength) throw new Error("space team name is too long");

  let parentPath: string | null = null;
  if (input.parentId) {
    const parent = await store.findById(input.spaceId, input.parentId);
    // A parent from another space would leak teams across the boundary.
    if (!parent) throw new Error("parent team not found");
    parentPath = parent.path;
  }

  if (await store.findByParentAndName(input.spaceId, input.parentId, name)) {
    throw new Error("space team already exists under this parent");
  }

  const id = createSpaceTeamId(input.spaceId, input.parentId, name);
  const path = buildSpaceTeamPath(parentPath, id);
  const row: SpaceTeamRecord = {
    id,
    spaceId: input.spaceId,
    parentId: input.parentId,
    name,
    path,
    depth: spaceTeamDepth(path),
    status: "active",
  };
  await store.insert(row);
  return row;
}

/** Return the space's teams as a tree; orphans are ignored rather than silently re-rooted. */
export async function listSpaceTeamTree(input: { spaceId: string }, store: SpaceTeamStore): Promise<SpaceTeamNode[]> {
  // Depth first so parents always exist before their children; siblings then read
  // in name order, which is what the tree view shows.
  const rows = (await store.listBySpace(input.spaceId))
    .slice()
    .sort((a, b) => a.depth - b.depth || a.name.localeCompare(b.name, "zh-CN"));
  const byId = new Map(rows.map((row) => [row.id, { ...row, children: [] as SpaceTeamNode[] }]));
  const roots: SpaceTeamNode[] = [];
  for (const row of rows) {
    const node = byId.get(row.id)!;
    if (row.parentId === null) { roots.push(node); continue; }
    const parent = byId.get(row.parentId);
    if (parent) parent.children.push(node);
  }
  const sortChildren = (nodes: SpaceTeamNode[]) => {
    nodes.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    for (const node of nodes) sortChildren(node.children);
  };
  sortChildren(roots);
  return roots;
}

/**
 * Move a team under a new parent. The whole subtree keeps its relative shape, so
 * every descendant path is rewritten with the same prefix swap.
 */
export async function moveSpaceTeamParent(
  input: { spaceId: string; id: string; newParentId: string | null },
  store: SpaceTeamStore,
): Promise<void> {
  const team = await store.findById(input.spaceId, input.id);
  if (!team) throw new Error("space team not found");
  if (input.newParentId === team.parentId) return;

  let newParentPath: string | null = null;
  if (input.newParentId) {
    const parent = await store.findById(input.spaceId, input.newParentId);
    if (!parent) throw new Error("parent team not found");
    // Moving under itself or a descendant would detach the subtree.
    if (wouldCreateTreeCycle({ movingPath: team.path, targetParentPath: parent.path })) {
      throw new Error("space team move would create a cycle");
    }
    if (parent.id === team.id) throw new Error("space team move would create a cycle");
    newParentPath = parent.path;
  }

  const newPath = buildSpaceTeamPath(newParentPath, team.id);
  const target = await store.findByParentAndName(input.spaceId, input.newParentId, team.name);
  if (target && target.id !== team.id) throw new Error("space team already exists under this parent");

  await store.updateSubtreePathPrefix({ spaceId: input.spaceId, fromPrefix: team.path, toPrefix: newPath });
  await store.updateParent({ spaceId: input.spaceId, id: team.id, parentId: input.newParentId, path: newPath });
}
