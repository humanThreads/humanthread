import type { Prisma } from "@prisma/client";
import { prisma } from "./prisma";

/** 独立维护入口：每次最多500条，不依赖Web或Worker调度。 */
export async function cleanupWorkerClaimScanCursors(input: {
  now: Date;
  db?: { workerClaimScanCursor: {
    findMany(args: Prisma.WorkerClaimScanCursorFindManyArgs): Promise<Array<{ id: string; version: number; updatedAt: Date }>>;
    deleteMany(args: Prisma.WorkerClaimScanCursorDeleteManyArgs): Promise<{ count: number }>;
  } };
}): Promise<{ count: number }> {
  if (!(input.now instanceof Date) || !Number.isFinite(input.now.getTime())) {
    throw new Error("Invalid Worker cursor cleanup time");
  }
  const db = input.db ?? prisma;
  const cutoff = new Date(input.now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const stale = await db.workerClaimScanCursor.findMany({
    where: { updatedAt: { lt: cutoff } }, orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: 500, select: { id: true, version: true, updatedAt: true },
  });
  if (!stale.length) return { count: 0 };
  return db.workerClaimScanCursor.deleteMany({
    where: { updatedAt: { lt: cutoff }, OR: stale.map(({ id, version }) => ({ id, version })) },
  });
}
