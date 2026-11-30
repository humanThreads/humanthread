import { assertCanReadTask, buildAccessibleTaskWhere, prisma, smartTeamIdentityDigest, smartTeamPersistence, TaskAccessError } from "@humanthread/db";
import { inspectSmartTeamRun, type SmartTeamRun, type SmartTeamRunLivePolicy } from "@humanthread/orchestration-core";
import { getSmartTeamLivePolicy, readSmartTeamDispatchReceipt, smartTeamDispatchCommandId } from "./smart-team-dispatch";
import { resolveSmartTeamPermission } from "./smart-team-project";
import { decodeSmartTeamRun, smartTeamActorGateKeys } from "./smart-team-run-read";

interface Input { projectId: string; userId: string; teamId?: string; cursor?: string }
interface TeamSummary { id: string; name: string; version: number; humanCount: number; agentCount: number }
interface VisibleRun {
  id: string; definitionId: string; state: SmartTeamRun;
  task: { id: string; shortId: string | null; title: string; createdAt: Date; priority: number };
}
export interface SmartTeamWorkbenchDependencies {
  authorize(input: Pick<Input, "projectId" | "userId">): Promise<boolean>;
  memberKey(userId: string): string;
  teams(projectId: string): Promise<TeamSummary[]>;
  policy(projectId: string): Promise<SmartTeamRunLivePolicy>;
  visibleRuns(input: Input): Promise<{ runs: VisibleRun[]; nextCursor: string | null } | null>;
}
const digest = /^[a-f0-9]{32}$/;
const scanPage = 30;
export async function readSmartTeamWorkbench(input: Input, deps: SmartTeamWorkbenchDependencies = defaults) {
  if (!await deps.authorize({ projectId: input.projectId, userId: input.userId })) return null;
  if ((input.teamId !== undefined && !digest.test(input.teamId)) || (input.cursor !== undefined && !digest.test(input.cursor))) return null;
  const teams = await deps.teams(input.projectId);
  if (input.teamId && !teams.some(({ id }) => id === input.teamId)) return null;
  const selected = input.teamId ?? teams[0]?.id;
  if (!selected) return { teams, runs: [], nextCursor: null };
  const [page, policy] = await Promise.all([deps.visibleRuns({ ...input, teamId: selected }), deps.policy(input.projectId)]);
  if (!page) return null;
  const actorKey = deps.memberKey(input.userId);
  const runs = page.runs.filter((run) => run.definitionId === selected).map((run) => {
    const inspection = inspectSmartTeamRun(run.state, policy);
    return { ...run, task: { ...run.task, createdAt: run.task.createdAt.toISOString() }, inspection,
      ownGateKeys: smartTeamActorGateKeys(run.state, inspection, policy, actorKey) };
  });
  return { teams, runs, nextCursor: page.nextCursor };
}

const defaults: SmartTeamWorkbenchDependencies = {
  authorize: async (input) => Boolean(await resolveSmartTeamPermission(input)),
  memberKey: (userId) => smartTeamIdentityDigest("human", userId),
  async teams(projectId) {
    const store = smartTeamPersistence(prisma);
    return (await store.list(projectId)).map((row) => {
      const count = (kind: "agent" | "human") => new Set(row.definition.roles.filter((role) => role.kind === kind).flatMap((role) => role.memberIds)).size;
      return { id: row.id, name: row.definition.name, version: row.publishedVersion, humanCount: count("human"), agentCount: count("agent") };
    });
  },
  policy: getSmartTeamLivePolicy,
  async visibleRuns(input) {
    const scope = { definition: { projectDigest: smartTeamIdentityDigest("project", input.projectId) }, ...(input.teamId && { definitionId: input.teamId }) };
    const anchor = input.cursor ? await prisma.smartTeamRunRecord.findFirst({ where: { ...scope, id: input.cursor }, select: { id: true, createdAt: true } }) : null;
    if (input.cursor && !anchor) return null;
    if (anchor) {
      const receipt = await readSmartTeamDispatchReceipt(input.projectId, anchor.id);
      if (!receipt || !await prisma.task.findFirst({ where: { id: receipt.taskId, projectId: input.projectId }, select: { id: true } })) return null;
      try { await assertCanReadTask({ taskId: receipt.taskId, userId: input.userId }); }
      catch (error) { if (error instanceof TaskAccessError) return null; throw error; }
    }
    const rows = await prisma.smartTeamRunRecord.findMany({ where: { ...scope, ...(anchor && { OR: [{ createdAt: { lt: anchor.createdAt } },
      { createdAt: anchor.createdAt, id: { lt: anchor.id } }] }) }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: scanPage + 1,
      select: { id: true, definitionId: true, state: true, stateRevision: true, publishedVersion: true, taskDigest: true } });
    const displayed = rows.slice(0, scanPage);
    if (!displayed.length) return { runs: [], nextCursor: null };
    const receipts = await prisma.commandReceipt.findMany({ where: { id: { in: displayed.map(({ id }) => smartTeamDispatchCommandId(id)) },
      status: "completed", aggregateType: "task" }, select: { id: true, aggregateId: true } });
    const idsByReceipt = new Map(receipts.map(({ id, aggregateId }) => [id, aggregateId]));
    const tasks = await prisma.task.findMany({ where: { AND: [buildAccessibleTaskWhere(input), { id: { in: receipts.map(({ aggregateId }) => aggregateId) } }] },
      select: { id: true, shortId: true, title: true, createdAt: true, priority: true } });
    const tasksById = new Map(tasks.map((task) => [task.id, task]));
    const runs: VisibleRun[] = [];
    for (let index = 0; index < displayed.length; index += 8) {
      const batch = await Promise.all(displayed.slice(index, index + 8).map(async (row) => {
        const taskId = idsByReceipt.get(smartTeamDispatchCommandId(row.id));
        const task = taskId && tasksById.get(taskId);
        if (!task || smartTeamIdentityDigest("task", task.id) !== row.taskDigest) return null;
        // Enforce the identical task-read policy as flow/detail before exposing task or event data.
        try { await assertCanReadTask({ taskId: task.id, userId: input.userId }); }
        catch (error) { if (error instanceof TaskAccessError) return null; throw error; }
        return { id: row.id, definitionId: row.definitionId, task, state: decodeSmartTeamRun(row) };
      }));
      runs.push(...batch.filter((row) => row !== null));
    }
    // A client-visible cursor must point to a task the actor is allowed to read.
    return { runs, nextCursor: rows.length > scanPage ? runs.at(-1)?.id ?? null : null };
  },
};
