import { createHash } from "node:crypto";

import { prisma } from "@humanthread/db";

const REPAIR_REASONS = new Set([
  "subloop_attempt_limit_exceeded",
  "max_repeat_count_exhausted",
  "max_transitions_exhausted",
  "edge_max_traversals_exhausted",
]);

interface LoopRepairTaskTransaction {
  loopRun: { updateMany(args: unknown): Promise<{ count: number }> };
  task: { createMany(args: unknown): Promise<{ count: number }> };
}

class RepairTaskSnapshotChanged extends Error {}

export interface LoopRepairTaskDb {
  $transaction<T>(callback: (tx: LoopRepairTaskTransaction) => Promise<T>): Promise<T>;
  loopRun: {
    findMany(args: unknown): Promise<Array<{
      id: string;
      projectId: string | null;
      taskId: string | null;
      status: string;
      statusReason: string | null;
      stopReason: string | null;
      task: {
        id: string;
        teamId: string;
        spaceId: string;
        projectId: string | null;
        title: string;
        visibility: string;
        acceptanceMode: string;
        createdById: string;
      } | null;
    }>>;
  };
}

export interface EnsureLoopRepairTasksInput {
  limit?: number;
  now?: Date;
}

export interface LoopRepairTaskResult {
  loopRunId: string;
  taskId: string;
  created: boolean;
}

export interface LoopRepairTaskProjection {
  scanned: number;
  created: LoopRepairTaskResult[];
  existing: LoopRepairTaskResult[];
  skipped: string[];
}

/**
 * Budget exhaustion is a platform outcome, not a reason to lose the user's
 * optimization intent. The repair task is a durable child of the original
 * Task and uses a deterministic id so repeated scheduler passes never create
 * duplicates.
 */
export async function ensureLoopRepairTasks(
  input: EnsureLoopRepairTasksInput = {},
  db: LoopRepairTaskDb = prisma as unknown as LoopRepairTaskDb,
): Promise<LoopRepairTaskProjection> {
  const limit = input.limit ?? 100;
  if (!Number.isInteger(limit) || limit <= 0 || limit > 1_000) {
    throw validationError("Loop repair scan limit must be between 1 and 1000");
  }
  const now = input.now ?? new Date();
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw validationError("Loop repair scan time is invalid");
  }

  const runs = await db.loopRun.findMany({
    where: {
      engineKind: "graph_v1",
      repairTaskId: null,
      task: { isNot: null },
      status: { in: ["failed", "exhausted"] },
      taskId: { not: null },
      OR: [...REPAIR_REASONS].flatMap((reason) => [
        { statusReason: reason },
        { stopReason: reason },
      ]),
    },
    orderBy: [{ finishedAt: "asc" }, { id: "asc" }],
    take: limit,
    select: {
      id: true,
      projectId: true,
      taskId: true,
      status: true,
      statusReason: true,
      stopReason: true,
      task: {
        select: {
          id: true,
          teamId: true,
          spaceId: true,
          projectId: true,
          title: true,
          visibility: true,
          acceptanceMode: true,
          createdById: true,
        },
      },
    },
  });

  const created: LoopRepairTaskResult[] = [];
  const existing: LoopRepairTaskResult[] = [];
  const skipped: string[] = [];
  for (const run of runs) {
    const reason = repairReason(run);
    if (!run.task || !reason) {
      skipped.push(run.id);
      continue;
    }
    const parentTask = run.task;
    const taskId = repairTaskId(run.id, reason);
    const description = repairTaskDescription(run, reason);
    try {
      const inserted = await db.$transaction(async (tx) => {
        const inserted = await tx.task.createMany({
          data: [{
            id: taskId,
            teamId: parentTask.teamId,
            projectId: parentTask.projectId ?? run.projectId,
            spaceId: parentTask.spaceId,
            createdById: parentTask.createdById,
            statusCategory: "todo",
            visibility: parentTask.visibility,
            title: `Loop 超限修复：${parentTask.title}`.slice(0, 191),
            description,
            contentMarkdown: description,
            status: "pending",
            executorType: "ai",
            queuePosition: 0,
            parentTaskId: parentTask.id,
            objective: "定位并修复 Loop 执行预算或流程配置问题后重新运行原任务。",
            taskType: "loop_repair",
            acceptanceMode: parentTask.acceptanceMode === "none" ? "none" : "manual",
            executionMode: "agent",
            version: 1,
            createdAt: now,
            updatedAt: now,
          }],
          skipDuplicates: true,
        });
        const marked = await tx.loopRun.updateMany({
          where: {
            id: run.id,
            engineKind: "graph_v1",
            repairTaskId: null,
            taskId: run.taskId,
            status: run.status,
            statusReason: run.statusReason,
            stopReason: run.stopReason,
          },
          data: { repairTaskId: taskId },
        });
        // Roll back a newly inserted child if this snapshot lost its CAS.
        if (marked.count !== 1) throw new RepairTaskSnapshotChanged();
        return inserted;
      });
      const result = { loopRunId: run.id, taskId, created: inserted.count === 1 };
      (inserted.count === 1 ? created : existing).push(result);
    } catch (error) {
      if (!(error instanceof RepairTaskSnapshotChanged)) throw error;
      skipped.push(run.id);
    }
  }

  return { scanned: runs.length, created, existing, skipped };
}

function repairReason(run: {
  statusReason: string | null;
  stopReason: string | null;
}): string | null {
  return [run.statusReason, run.stopReason]
    .map((reason) => reason?.trim())
    .find((reason): reason is string => Boolean(reason && REPAIR_REASONS.has(reason))) ?? null;
}

function repairTaskId(loopRunId: string, reason: string): string {
  return createHash("md5").update(["loop-repair", loopRunId, reason].join("\0")).digest("hex");
}

function repairTaskDescription(run: {
  id: string;
  projectId: string | null;
  taskId: string | null;
  status: string;
  statusReason: string | null;
  stopReason: string | null;
  task: { id: string; title: string } | null;
}, reason: string): string {
  return [
    "Loop 自动修复子任务。",
    "",
    `原任务：${run.task?.title ?? run.taskId ?? "未知"}`,
    `LoopRun：${run.id}`,
    `运行状态：${run.status}`,
    `终止原因：${reason}`,
    run.projectId ? `项目：${run.projectId}` : null,
    "",
    "请先定位预算耗尽或流程回边配置问题，完成必要修复后重新运行原任务，并保留失败证据用于复盘。",
  ].filter((line): line is string => line !== null).join("\n");
}

function validationError(message: string): Error {
  return Object.assign(new Error(message), { code: "validation_failed" });
}
