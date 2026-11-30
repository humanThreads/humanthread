import { createHash } from "node:crypto";

import { prisma } from "../../../../../packages/db/src/index";

interface WorkbenchNotificationStateDb {
  workbenchNotificationRead: {
    findMany: typeof prisma.workbenchNotificationRead.findMany;
    upsert: typeof prisma.workbenchNotificationRead.upsert;
    createMany: typeof prisma.workbenchNotificationRead.createMany;
  };
}

/** Deterministic row id. The previous `${userId}:${notificationId}` scheme was
    truncated to 128 chars, so two long notification ids sharing a prefix could
    collide and silently drop a read marker. A digest is fixed-width and safe. */
function readRowId(userId: string, notificationId: string): string {
  return createHash("md5").update(`workbench-notification-read:${userId}:${notificationId}`).digest("hex");
}

function normalizeNotificationIds(notificationIds: readonly string[]): string[] {
  return Array.from(
    new Set(notificationIds.map((value) => value.trim()).filter(Boolean)),
  );
}

export async function getReadWorkbenchNotificationIds(input: {
  userId: string;
  notificationIds: string[];
  db?: WorkbenchNotificationStateDb;
}): Promise<Set<string>> {
  const normalizedIds = normalizeNotificationIds(input.notificationIds);

  if (normalizedIds.length === 0) {
    return new Set();
  }

  const rows = await (input.db ?? prisma).workbenchNotificationRead.findMany({
    where: {
      userId: input.userId,
      notificationId: {
        in: normalizedIds,
      },
    },
    select: {
      notificationId: true,
    },
  });

  return new Set(rows.map((row) => row.notificationId));
}

export async function markWorkbenchNotificationRead(input: {
  userId: string;
  notificationId: string;
  db?: WorkbenchNotificationStateDb;
}): Promise<void> {
  const notificationId = input.notificationId.trim();

  if (!notificationId) {
    return;
  }

  await (input.db ?? prisma).workbenchNotificationRead.upsert({
    where: {
      userId_notificationId: {
        userId: input.userId,
        notificationId,
      },
    },
    update: {
      readAt: new Date(),
    },
    create: {
      id: readRowId(input.userId, notificationId),
      userId: input.userId,
      notificationId,
      readAt: new Date(),
    },
  });
}

/** Marks the given notifications read in one statement. Existing rows are left
    untouched (`skipDuplicates`) because they are already read. */
export async function markWorkbenchNotificationsRead(input: {
  userId: string;
  notificationIds: readonly string[];
  db?: WorkbenchNotificationStateDb;
}): Promise<number> {
  const notificationIds = normalizeNotificationIds(input.notificationIds);

  if (notificationIds.length === 0) {
    return 0;
  }

  const readAt = new Date();
  const result = await (input.db ?? prisma).workbenchNotificationRead.createMany({
    data: notificationIds.map((notificationId) => ({
      id: readRowId(input.userId, notificationId),
      userId: input.userId,
      notificationId,
      readAt,
    })),
    skipDuplicates: true,
  });

  return result.count;
}
