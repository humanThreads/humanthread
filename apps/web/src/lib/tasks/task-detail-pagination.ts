import { z } from "zod";

const originalCollections = z.enum(["comments", "activities", "childTasks"]);
const createdCollections = z.enum(["comments", "activities", "childTasks", "predecessorDependencies", "successorDependencies", "attachments", "documentLinks"]);
export const taskDetailCollectionSchema = z.enum([...createdCollections.options, "reminders"]);
export type TaskDetailCollection = z.infer<typeof taskDetailCollectionSchema>;
export interface TaskCollectionPageInfo { total: number; limit: number; hasMore: boolean; nextCursor: string | null }
export type TaskDetailCollections = Record<z.infer<typeof originalCollections>, TaskCollectionPageInfo> & Partial<Record<Exclude<TaskDetailCollection, z.infer<typeof originalCollections>>, TaskCollectionPageInfo>>;
const identity = { taskId: z.string().min(1), spaceId: z.string().min(1), includeArchived: z.boolean(), id: z.string().min(1) };
const v1 = z.object({ ...identity, version: z.literal(1), collection: originalCollections, createdAt: z.iso.datetime() }).strict();
const v2 = z.union([
  z.object({ ...identity, version: z.literal(2), collection: createdCollections, sortField: z.literal("createdAt"), sortValue: z.iso.datetime() }).strict(),
  z.object({ ...identity, version: z.literal(2), collection: z.literal("reminders"), sortField: z.literal("remindAt"), sortValue: z.iso.datetime() }).strict(),
]);
const cursorSchema = z.union([v2, v1.transform(({ createdAt, ...cursor }) => ({ ...cursor, sortField: "createdAt" as const, sortValue: createdAt }))]);
export type TaskCollectionCursor = z.infer<typeof cursorSchema>;
type CursorIdentity = { taskId: string; spaceId: string; id: string; includeArchived?: boolean };
export function encodeTaskCollectionCursor(input: CursorIdentity & (
  { collection: z.infer<typeof createdCollections>; createdAt: Date | string } |
  { collection: "reminders"; remindAt: Date | string }
)) {
  const reminder = input.collection === "reminders";
  const sortValue = new Date(reminder ? input.remindAt : input.createdAt).toISOString();
  const cursor = v2.parse({ taskId: input.taskId, spaceId: input.spaceId, id: input.id, includeArchived: input.includeArchived ?? false, collection: input.collection, version: 2, sortField: reminder ? "remindAt" : "createdAt", sortValue });
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}
export function parseTaskCollectionRequest(collectionValue: string, params: URLSearchParams) {
  const collection = taskDetailCollectionSchema.parse(collectionValue);
  const rawLimit = params.get("limit");
  const limit = rawLimit === null ? 20 : z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(100)).parse(rawLimit);
  const rawCursor = params.get("cursor");
  let cursor: TaskCollectionCursor | undefined;
  if (rawCursor !== null) {
    z.string().min(1).max(4096).regex(/^[A-Za-z0-9_-]+$/).parse(rawCursor);
    let decoded: unknown;
    try { decoded = JSON.parse(Buffer.from(rawCursor, "base64url").toString("utf8")); } catch { decoded = null; }
    cursor = cursorSchema.parse(decoded);
    z.literal(collection).parse(cursor.collection);
  }
  const archived = params.get("includeArchived");
  if (archived !== null) z.enum(["true", "false"]).parse(archived);
  return { collection, limit, cursor, includeArchived: archived === "true" };
}
