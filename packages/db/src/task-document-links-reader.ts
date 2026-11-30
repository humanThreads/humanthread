import { Prisma } from "@prisma/client";
import { buildTaskDocumentReadSql } from "./document-read-predicate";

export interface TaskDocumentLinkPosition { createdAt: Date; id: string }
export interface TaskDocumentLinksTx {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
}
interface LinkRow { id: string; createdAt: Date; documentId: string; title: string; path: string; version: number }

/** 调用方必须先授权父任务，并在同一短RepeatableRead事务中调用。
 * 无默认数据库实例，防止误将mock或隔离测试连接到应用库。
 * 原始位置由Web层绑定user/space/task/collection/includeArchived后编码。
 */
export async function readTaskDocumentLinksPage(input: {
  tx: TaskDocumentLinksTx; userId: string; spaceId: string; taskId: string;
  limit: number; cursor?: TaskDocumentLinkPosition;
}) {
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100
    || [input.userId, input.spaceId, input.taskId].some((id) => !id || id.length > 96)
    || (input.cursor && (!(input.cursor.createdAt instanceof Date)
      || !Number.isFinite(input.cursor.createdAt.getTime()) || !input.cursor.id || input.cursor.id.length > 96))) {
    throw new Error("Invalid task document link page input");
  }
  const common = buildTaskDocumentReadSql(input);
  const counts = await input.tx.$queryRaw<Array<{ total: bigint | number; incompleteAncestors: bigint | number }>>(Prisma.sql`${common}
    SELECT COUNT(*) AS total, (SELECT incompleteAncestors FROM traversal_integrity) AS incompleteAncestors FROM readable_links`);
  const count = counts[0];
  if (!count || Number(count.incompleteAncestors) !== 0) {
    throw Object.assign(new Error("Document ancestor traversal incomplete"), { code: "document_ancestor_traversal_incomplete" });
  }
  const total = Number(count.total);
  if (!Number.isSafeInteger(total) || total < 0) throw new Error("Invalid document link total");
  const after = input.cursor ? Prisma.sql`WHERE createdAt > ${input.cursor.createdAt}
    OR (createdAt = ${input.cursor.createdAt} AND id > ${input.cursor.id})` : Prisma.empty;
  const rows = await input.tx.$queryRaw<LinkRow[]>(Prisma.sql`${common}
    SELECT id, createdAt, documentId, title, path, version FROM readable_links
    ${after} ORDER BY createdAt ASC, id ASC LIMIT ${input.limit + 1}`);
  const hasMore = rows.length > input.limit;
  const items = rows.slice(0, input.limit).map((row) => ({
    id: row.id, createdAt: row.createdAt,
    document: { id: row.documentId, title: row.title, path: row.path, version: row.version },
  }));
  const last = items.at(-1);
  return { items, total, hasMore, nextPosition: hasMore && last ? { createdAt: last.createdAt, id: last.id } : null };
}
