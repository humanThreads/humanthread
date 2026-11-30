import { describe, expect, it, vi } from "vitest";
import {
  detachChildTask,
  linkTaskRelation,
  listTaskRelationCandidates,
  unlinkTaskRelation,
} from "./task-relations";

function baseDb(overrides: Record<string, unknown> = {}) {
  return {
    assertCanReadTask: vi.fn(),
    assertCanEditTask: vi.fn(),
    task: {
      findUnique: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    taskDependency: {
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({ id: "dependency_1" }),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    taskActivity: { create: vi.fn().mockResolvedValue({}) },
    ...overrides,
  } as never;
}

describe("task relations", () => {
  it("searches candidates inside the task Space and Project while excluding existing relations", async () => {
    const findMany = vi.fn()
      .mockResolvedValueOnce([{ id: "child_1", shortId: "HT2", title: "已有子任务", statusCategory: "todo", project: null }])
      .mockResolvedValueOnce([{ id: "task_2", shortId: "HT3", title: "候选任务", statusCategory: "todo", project: { name: "humanthread" } }]);
    const db = baseDb({
      task: {
        findUnique: vi.fn().mockResolvedValue({ id: "task_1", spaceId: "space_1", projectId: "project_1", title: "父任务" }),
        findMany,
      },
      taskDependency: {
        findMany: vi.fn().mockResolvedValue([{ predecessorTaskId: "task_9", successorTaskId: "task_1", type: "blocks" }]),
        create: vi.fn(),
        deleteMany: vi.fn(),
      },
    });

    await expect(listTaskRelationCandidates({ userId: "user_1", taskId: "task_1", query: "HT3", db })).resolves.toEqual([
      { id: "task_2", shortId: "HT3", title: "候选任务", statusCategory: "todo", project: { name: "humanthread" } },
    ]);
    const search = findMany.mock.calls[1]?.[0] as { where: Record<string, unknown> };
    expect(search.where).toMatchObject({ spaceId: "space_1", projectId: "project_1", archivedAt: null });
    expect(search.where.OR).toEqual([{ shortId: { contains: "HT3" } }, { title: { contains: "HT3" } }]);
    expect(search.where.id).toEqual({ notIn: expect.arrayContaining(["task_1", "child_1", "task_9"]) });
  });

  it("creates a dependency for the selected relation type and records activity", async () => {
    const create = vi.fn().mockResolvedValue({ id: "dependency_1" });
    const activityCreate = vi.fn().mockResolvedValue({});
    const db = baseDb({
      task: {
        findUnique: vi.fn()
          .mockResolvedValueOnce({ id: "task_1", spaceId: "space_1", projectId: "project_1", title: "本任务" })
          .mockResolvedValueOnce({ id: "task_2", spaceId: "space_1", projectId: "project_1", title: "前置任务" }),
      },
      taskDependency: { findMany: vi.fn().mockResolvedValue([]), create, deleteMany: vi.fn() },
      taskActivity: { create: activityCreate },
    });

    await expect(linkTaskRelation({ userId: "user_1", taskId: "task_1", relatedTaskId: "task_2", relationType: "blocks", db }))
      .resolves.toMatchObject({ relatedTaskId: "task_2", relationType: "blocks" });
    expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({
      predecessorTaskId: "task_2",
      successorTaskId: "task_1",
      type: "blocks",
      createdByActor: "user:user_1",
    }) });
    expect(activityCreate).toHaveBeenCalledTimes(1);
  });

  it("rejects cross-Project links and self links", async () => {
    const selfDb = baseDb({ task: { findUnique: vi.fn().mockResolvedValue({ id: "task_1", spaceId: "space_1", projectId: "project_1", title: "本任务" }) } });
    await expect(linkTaskRelation({ userId: "user_1", taskId: "task_1", relatedTaskId: "task_1", relationType: "relates", db: selfDb })).rejects.toThrow("自身");

    const crossDb = baseDb({
      task: {
        findUnique: vi.fn()
          .mockResolvedValueOnce({ id: "task_1", spaceId: "space_1", projectId: "project_1", title: "本任务" })
          .mockResolvedValueOnce({ id: "task_2", spaceId: "space_1", projectId: "project_2", title: "他项目任务" }),
      },
    });
    await expect(linkTaskRelation({ userId: "user_1", taskId: "task_1", relatedTaskId: "task_2", relationType: "relates", db: crossDb })).rejects.toThrow("同一项目");
  });

  it("unlinks dependencies and detaches child tasks scoped to the current task", async () => {
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const activityCreate = vi.fn().mockResolvedValue({});
    const db = baseDb({
      task: { findUnique: vi.fn(), findMany: vi.fn(), updateMany },
      taskDependency: { findMany: vi.fn(), create: vi.fn(), deleteMany },
      taskActivity: { create: activityCreate },
    });

    await expect(unlinkTaskRelation({ userId: "user_1", taskId: "task_1", dependencyId: "dependency_1", db })).resolves.toEqual({ removed: true });
    expect(deleteMany).toHaveBeenCalledWith({ where: { id: "dependency_1", OR: [{ predecessorTaskId: "task_1" }, { successorTaskId: "task_1" }] } });

    await expect(detachChildTask({ userId: "user_1", taskId: "task_1", childTaskId: "child_1", db })).resolves.toEqual({ removed: true });
    expect(updateMany).toHaveBeenCalledWith({ where: { id: "child_1", parentTaskId: "task_1" }, data: { parentTaskId: null, version: { increment: 1 } } });
    expect(activityCreate).toHaveBeenCalledTimes(2);
  });
});
