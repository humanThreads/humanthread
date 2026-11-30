import { createHash } from "node:crypto";
import {
  addTaskDependencyRecord,
  assertCanEditTask,
  assertCanReadTask,
  prisma,
} from "@humanthread/db";

export type TaskRelationType = "blocks" | "relates";

type ScopedTask = { id: string; spaceId: string; projectId: string | null; title: string; shortId?: string | null };
type RelationCandidate = { id: string; shortId: string | null; title: string; statusCategory: string | null; project: { name: string } | null };
type DependencyRow = { id?: string; predecessorTaskId: string; successorTaskId: string; type: string };

type TaskRelationDb = {
  $transaction?<T>(fn: (tx: TaskRelationDb) => Promise<T>): Promise<T>;
  task: {
    findUnique(args: unknown): Promise<ScopedTask | null>;
    findMany?(args: unknown): Promise<RelationCandidate[]>;
    updateMany?(args: unknown): Promise<{ count: number }>;
  };
  taskDependency: {
    findMany(args: unknown): Promise<DependencyRow[]>;
    create(args: unknown): Promise<unknown>;
    deleteMany(args: unknown): Promise<{ count: number }>;
  };
  taskActivity?: { create(args: unknown): Promise<unknown> };
  assertCanReadTask?: typeof assertCanReadTask;
  assertCanEditTask?: typeof assertCanEditTask;
};

/** Relation search stays inside the task scope: same Space, and same Project for project tasks. */
export async function listTaskRelationCandidates(input: { userId: string; taskId: string; query: string; db?: TaskRelationDb }) {
  const db = input.db ?? prisma as unknown as TaskRelationDb;
  await (db.assertCanReadTask ?? assertCanReadTask)({ userId: input.userId, taskId: input.taskId });
  const query = input.query.trim();
  if (!query) return [];
  const task = await db.task.findUnique({
    where: { id: input.taskId },
    select: { id: true, spaceId: true, projectId: true, title: true },
  });
  if (!task) throw new Error("Task not found");
  if (!db.task.findMany) throw new Error("Task search is unavailable");
  const [linked, children] = await Promise.all([
    db.taskDependency.findMany({ where: { OR: [{ predecessorTaskId: task.id }, { successorTaskId: task.id }] }, select: { predecessorTaskId: true, successorTaskId: true, type: true } }),
    db.task.findMany({ where: { parentTaskId: task.id }, select: { id: true, shortId: true, title: true, statusCategory: true, project: { select: { name: true } } } }),
  ]);
  const excluded = new Set<string>([task.id, ...children.map((child) => child.id)]);
  for (const dependency of linked) {
    excluded.add(dependency.predecessorTaskId);
    excluded.add(dependency.successorTaskId);
  }
  const candidates = await db.task.findMany({
    where: {
      spaceId: task.spaceId,
      archivedAt: null,
      id: { notIn: [...excluded] },
      ...(task.projectId ? { projectId: task.projectId } : {}),
      // Task numbers are searched by prefix/fragment so typing `HT1000` finds
      // `HT100052`; titles remain a contains match.
      OR: [{ shortId: { contains: query } }, { title: { contains: query } }],
    },
    select: { id: true, shortId: true, title: true, statusCategory: true, project: { select: { name: true } } },
    orderBy: { updatedAt: "desc" },
    take: 12,
  });
  return candidates.filter((candidate) => !excluded.has(candidate.id));
}

export async function linkTaskRelation(input: { userId: string; taskId: string; relatedTaskId: string; relationType: TaskRelationType; db?: TaskRelationDb }) {
  const db = input.db ?? prisma as unknown as TaskRelationDb;
  await (db.assertCanEditTask ?? assertCanEditTask)({ userId: input.userId, taskId: input.taskId });
  if (input.relatedTaskId === input.taskId) throw new Error("不能关联任务自身");
  const [task, related] = await Promise.all([
    db.task.findUnique({ where: { id: input.taskId }, select: { id: true, spaceId: true, projectId: true, title: true } }),
    db.task.findUnique({ where: { id: input.relatedTaskId }, select: { id: true, spaceId: true, projectId: true, title: true } }),
  ]);
  if (!task || !related) throw new Error("Task not found");
  if (task.spaceId !== related.spaceId) throw new Error("只能关联同一 Space 内的任务");
  if (!task.projectId || task.projectId !== related.projectId) throw new Error("任务依赖需要两个任务属于同一项目");
  const projectId = task.projectId;
  await withTransaction(db, async (tx) => {
    await addTaskDependencyRecord({
      tx,
      dependency: {
        id: relationId("dependency", [projectId, related.id, task.id, input.relationType]),
        projectId,
        predecessorTaskId: related.id,
        successorTaskId: task.id,
        type: input.relationType,
        createdByActor: `user:${input.userId}`,
      },
    });
    await tx.taskActivity?.create({
      data: {
        id: relationId("activity", ["linked", task.id, related.id, input.relationType]),
        taskId: task.id,
        actorType: "user",
        actorUserId: input.userId,
        type: "task_relation_linked",
        message: input.relationType === "blocks" ? `已关联前置任务：${related.title}` : `已关联任务：${related.title}`,
        payload: { relatedTaskId: related.id, relationType: input.relationType },
      },
    });
  });
  return { relatedTaskId: related.id, relationType: input.relationType };
}

export async function unlinkTaskRelation(input: { userId: string; taskId: string; dependencyId: string; db?: TaskRelationDb }) {
  const db = input.db ?? prisma as unknown as TaskRelationDb;
  await (db.assertCanEditTask ?? assertCanEditTask)({ userId: input.userId, taskId: input.taskId });
  const removed = await withTransaction(db, async (tx) => {
    const result = await tx.taskDependency.deleteMany({
      where: { id: input.dependencyId, OR: [{ predecessorTaskId: input.taskId }, { successorTaskId: input.taskId }] },
    });
    if (result.count === 1) {
      await tx.taskActivity?.create({
        data: {
          id: relationId("activity", ["unlinked", input.taskId, input.dependencyId]),
          taskId: input.taskId,
          actorType: "user",
          actorUserId: input.userId,
          type: "task_relation_unlinked",
          message: "已解除任务依赖",
          payload: { dependencyId: input.dependencyId },
        },
      });
    }
    return result;
  });
  return { removed: removed.count === 1 };
}

export async function detachChildTask(input: { userId: string; taskId: string; childTaskId: string; db?: TaskRelationDb }) {
  const db = input.db ?? prisma as unknown as TaskRelationDb;
  await (db.assertCanEditTask ?? assertCanEditTask)({ userId: input.userId, taskId: input.taskId });
  if (!db.task.updateMany) throw new Error("Task update is unavailable");
  const updated = await withTransaction(db, async (tx) => {
    const result = await tx.task.updateMany!({
      where: { id: input.childTaskId, parentTaskId: input.taskId },
      data: { parentTaskId: null, version: { increment: 1 } },
    });
    if (result.count === 1) {
      await tx.taskActivity?.create({
        data: {
          id: relationId("activity", ["detached", input.taskId, input.childTaskId]),
          taskId: input.taskId,
          actorType: "user",
          actorUserId: input.userId,
          type: "task_child_detached",
          message: "已解除子任务关系",
          payload: { childTaskId: input.childTaskId },
        },
      });
    }
    return result;
  });
  return { removed: updated.count === 1 };
}

/** Keeps the mutation and its activity record in one transaction when the
    caller supplies a transactional client; the injected test double falls back
    to running them in sequence. */
async function withTransaction<T>(db: TaskRelationDb, run: (tx: TaskRelationDb) => Promise<T>): Promise<T> {
  if (typeof db.$transaction === "function") return db.$transaction((tx) => run(tx));
  return run(db);
}

function relationId(prefix: string, parts: string[]) {
  return createHash("md5").update(`${prefix}:${parts.join(":")}`).digest("hex");
}
