import { describe, expect, it, vi } from "vitest";
import {
  markWorkbenchNotificationRead,
  markWorkbenchNotificationsRead,
} from "./workbench-notification-state";

function baseDb() {
  return {
    workbenchNotificationRead: {
      findMany: vi.fn().mockResolvedValue([]),
      upsert: vi.fn().mockResolvedValue({}),
      createMany: vi.fn().mockResolvedValue({ count: 2 }),
    },
  } as never;
}

describe("workbench notification read state", () => {
  it("marks many notifications read in one statement and skips duplicates", async () => {
    const db = baseDb();
    const createMany = (db as unknown as { workbenchNotificationRead: { createMany: ReturnType<typeof vi.fn> } }).workbenchNotificationRead.createMany;

    await expect(markWorkbenchNotificationsRead({
      userId: "user_1",
      notificationIds: ["task:task_1", "event:event_1", "task:task_1", "  "],
      db,
    })).resolves.toBe(2);

    const call = createMany.mock.calls[0]?.[0] as { data: Array<Record<string, unknown>>; skipDuplicates: boolean };
    expect(call.skipDuplicates).toBe(true);
    // Duplicates and blanks collapse before the insert.
    expect(call.data).toHaveLength(2);
    expect(call.data.map((row) => row.notificationId)).toEqual(["task:task_1", "event:event_1"]);
    // Fixed-width digest ids keep long notification ids from colliding.
    for (const row of call.data) {
      expect(row.id).toMatch(/^[a-f0-9]{32}$/u);
      expect(row.userId).toBe("user_1");
    }
  });

  it("does not touch the database when there is nothing to mark", async () => {
    const db = baseDb();
    const createMany = (db as unknown as { workbenchNotificationRead: { createMany: ReturnType<typeof vi.fn> } }).workbenchNotificationRead.createMany;

    await expect(markWorkbenchNotificationsRead({ userId: "user_1", notificationIds: [], db })).resolves.toBe(0);
    expect(createMany).not.toHaveBeenCalled();
  });

  it("keeps the single-notification upsert keyed by user and notification", async () => {
    const db = baseDb();
    const upsert = (db as unknown as { workbenchNotificationRead: { upsert: ReturnType<typeof vi.fn> } }).workbenchNotificationRead.upsert;

    await markWorkbenchNotificationRead({ userId: "user_1", notificationId: "task:task_1", db });

    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId_notificationId: { userId: "user_1", notificationId: "task:task_1" } },
      create: expect.objectContaining({ id: expect.stringMatching(/^[a-f0-9]{32}$/u) }),
    }));
  });
});
