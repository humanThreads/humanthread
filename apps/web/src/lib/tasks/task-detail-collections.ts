import { z } from "zod";
import { buildAccessibleTaskWhere, prisma, readTaskDocumentLinksPage, type TaskDocumentLinksTx } from "../../../../../packages/db/src/index";
import { requireUserTaskReads } from "./task-rollout";
import { encodeTaskCollectionCursor, parseTaskCollectionRequest } from "./task-detail-pagination";

export interface CollectionRow { id: string; createdAt: Date; remindAt?: Date; [key: string]: unknown }
interface CollectionDelegate {
  findMany(args: unknown): Promise<CollectionRow[]>;
  count(args: unknown): Promise<number>;
}
export interface TaskCollectionTransaction extends TaskDocumentLinksTx {
  task: CollectionDelegate & { findFirst(args: unknown): Promise<{ id: string; spaceId: string } | null> };
  taskComment: CollectionDelegate;
  taskActivity: CollectionDelegate;
  taskDependency: CollectionDelegate;
  taskAttachment: CollectionDelegate;
  taskReminder: CollectionDelegate;
}
export interface TaskDetailCollectionDb extends TaskCollectionTransaction {
  $transaction<T>(read: (tx: TaskCollectionTransaction) => Promise<T>, options: { isolationLevel: "RepeatableRead" }): Promise<T>;
}
const selections = {
  comments: { id: true, contentMarkdown: true, createdAt: true, updatedAt: true, author: { select: { id: true, name: true, avatarUrl: true } } },
  activities: { id: true, type: true, actorType: true, message: true, payload: true, createdAt: true },
  childTasks: { id: true, title: true, statusCategory: true, createdAt: true },
  predecessorDependencies: { id: true, type: true, createdAt: true, successorTask: { select: { id: true, title: true, statusCategory: true } } },
  successorDependencies: { id: true, type: true, createdAt: true, predecessorTask: { select: { id: true, title: true, statusCategory: true } } },
  attachments: { id: true, originalName: true, mimeType: true, byteSize: true, createdAt: true },
  reminders: { id: true, remindAt: true, channel: true, status: true, createdAt: true },
};

/** Each request rechecks parent access; cursors are ordering hints, never authority.
 * Live pagination does not promise a snapshot across HTTP requests. */
export async function readTaskDetailCollection(input: {
  userId: string; taskId: string; spaceId?: string; collection: string;
  limit?: number; cursor?: string; includeArchived?: boolean; db?: TaskDetailCollectionDb;
}) {
  if (!input.db) requireUserTaskReads();
  const params = new URLSearchParams();
  if (input.limit !== undefined) params.set("limit", String(input.limit));
  if (input.cursor !== undefined) params.set("cursor", input.cursor);
  const { collection, limit, cursor } = parseTaskCollectionRequest(input.collection, params);
  if (cursor) {
    z.literal(input.taskId).parse(cursor.taskId);
    z.literal(input.includeArchived ?? false).parse(cursor.includeArchived);
  }
  const db = input.db ?? prisma as unknown as TaskDetailCollectionDb;
  return db.$transaction(async (tx) => {
    const parent = await tx.task.findFirst({
      where: { AND: [{ id: input.taskId }, buildAccessibleTaskWhere({ userId: input.userId, ...(input.spaceId ? { spaceId: input.spaceId } : {}), includeArchived: input.includeArchived ?? false })] },
      select: { id: true, spaceId: true },
    });
    if (!parent) throw Object.assign(new Error("Task not found"), { code: "task_not_found" });
    if (cursor) {
      z.literal(parent.id).parse(cursor.taskId);
      z.literal(parent.spaceId).parse(cursor.spaceId);
    }
    if (collection === "documentLinks") {
      const page = await readTaskDocumentLinksPage({
        tx, userId: input.userId, spaceId: parent.spaceId, taskId: parent.id, limit,
        ...(cursor ? { cursor: { createdAt: new Date(cursor.sortValue), id: cursor.id } } : {}),
      });
      return { collection, items: page.items as CollectionRow[], pageInfo: {
        total: page.total, limit, hasMore: page.hasMore,
        nextCursor: page.nextPosition ? encodeTaskCollectionCursor({ ...page.nextPosition, collection, taskId: parent.id, spaceId: parent.spaceId, includeArchived: input.includeArchived ?? false }) : null,
      } };
    }
    // Parent archived access is independent: legacy child collections included
    // archived children. Preserve that set while applying each child's policy.
    const targetAccess = buildAccessibleTaskWhere({ userId: input.userId, spaceId: parent.spaceId, includeArchived: true });
    const where = collection === "childTasks"
      ? { AND: [{ parentTaskId: parent.id }, targetAccess] }
      : collection === "predecessorDependencies" ? { predecessorTaskId: parent.id, successorTask: { is: targetAccess } }
      : collection === "successorDependencies" ? { successorTaskId: parent.id, predecessorTask: { is: targetAccess } }
      : { taskId: parent.id, ...(["comments", "attachments"].includes(collection) ? { deletedAt: null } : {}), ...(collection === "reminders" ? { status: { in: ["pending", "failed"] } } : {}) };
    const direction = collection === "activities" ? "desc" : "asc";
    const comparison = direction === "desc" ? "lt" : "gt";
    const sortField = collection === "reminders" ? "remindAt" : "createdAt";
    const boundary = cursor ? { OR: [
      { [sortField]: { [comparison]: new Date(cursor.sortValue) } },
      { [sortField]: new Date(cursor.sortValue), id: { [comparison]: cursor.id } },
    ] } : null;
    const delegate = collection === "comments" ? tx.taskComment : collection === "activities" ? tx.taskActivity
      : collection === "childTasks" ? tx.task : collection === "attachments" ? tx.taskAttachment
      : collection === "reminders" ? tx.taskReminder : tx.taskDependency;
    const [rows, total] = await Promise.all([
      delegate.findMany({ where: boundary ? { AND: [where, boundary] } : where, select: selections[collection], orderBy: [{ [sortField]: direction }, { id: direction }], take: limit + 1 }),
      delegate.count({ where }),
    ]);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map((row) => collection === "attachments" ? { ...row, byteSize: Number(row.byteSize) } : row);
    const last = items.at(-1);
    return { collection, items, pageInfo: {
      total, limit, hasMore,
      nextCursor: hasMore && last ? encodeTaskCollectionCursor({ taskId: parent.id, spaceId: parent.spaceId, includeArchived: input.includeArchived ?? false, id: last.id, ...(collection === "reminders" ? { collection, remindAt: last.remindAt! } : { collection, createdAt: last.createdAt }) }) : null,
    } };
  }, { isolationLevel: "RepeatableRead" });
}
