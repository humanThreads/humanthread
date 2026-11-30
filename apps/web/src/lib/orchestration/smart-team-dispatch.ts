import { createHash } from "node:crypto";
import { assertCanWriteProject, executeTaskCommand, prisma, smartTeamIdentityDigest, smartTeamPersistence, type TaskCommandTx } from "@humanthread/db";
import { createSmartTeamRun, inspectSmartTeamRun, validateSmartTeamDefinition, type SmartTeamDefinition, type SmartTeamPublishPolicy, type SmartTeamRun, type SmartTeamRunLivePolicy } from "@humanthread/orchestration-core";
import type { Prisma } from "@prisma/client";
import { createUserTask, userTaskCommandDependencies } from "@/lib/tasks/task-commands";
import { requireUserTaskWrites } from "@/lib/tasks/task-rollout";
import { listSmartTeamProjectMembers, resolveSmartTeamHumanUserIds } from "./smart-team-project";
import { manualTrialRolesAreSeparated } from "./smart-team-manual-template";

interface ProjectActor { userId: string; projectId: string }
export interface SmartTeamDispatchRequest {
  commandId: string;
  teamId: string;
  expectedTeamVersion: number;
  milestoneId: string;
  title: string;
  objective: string;
  scope: string[];
  acceptanceCriteria: string[];
  priority: number;
  budgetCents?: number;
  dueAt?: string;
}
interface Month { name: string; stage: string; status: string; projectId: string }
interface Receipt { id: string; taskId: string; checksum: string }
interface CreateDispatch {
  actor: ProjectActor;
  spaceId: string;
  id: string;
  checksum: string;
  state: SmartTeamRun;
  request: SmartTeamDispatchRequest;
  dueAt?: Date;
}
export interface SmartTeamDispatchDependencies {
  authorize(actor: ProjectActor): Promise<{ spaceId: string } | null>;
  milestone(projectId: string, milestoneId: string): Promise<Month | null>;
  team(projectId: string, teamId: string, version: number): Promise<{ latestVersion: number; definition: SmartTeamDefinition } | null>;
  members(projectId: string): Promise<SmartTeamPublishPolicy & SmartTeamRunLivePolicy>;
  readReceipt(projectId: string, id: string): Promise<Receipt | null>;
  create(input: CreateDispatch): Promise<Receipt>;
  now(): Date;
}
const messages = {
  forbidden: "没有当前项目的派发权限",
  invalid_milestone: "请选择当前项目中可用的唯一月份里程碑",
  team_version_changed: "所选团队版本已更新或不可用，请重新选择",
  executor_not_configured: "团队的必要执行配置或人工成员尚未就绪，未创建任务",
  invalid_request: "派发数据不完整或截止日期无效",
  command_conflict: "此派发编号已用于其他内容，请查看原任务或新建草案",
} as const;
export class SmartTeamDispatchError extends Error {
  constructor(readonly code: keyof typeof messages) { super(messages[code]); this.name = "SmartTeamDispatchError"; }
}

function normalizeRequest(request: SmartTeamDispatchRequest): SmartTeamDispatchRequest {
  const value: SmartTeamDispatchRequest = { commandId: request.commandId, teamId: request.teamId, expectedTeamVersion: request.expectedTeamVersion,
    milestoneId: request.milestoneId, title: request.title.trim(), objective: request.objective.trim(), scope: request.scope.map((item) => item.trim()),
    acceptanceCriteria: request.acceptanceCriteria.map((item) => item.trim()), priority: request.priority,
    ...(request.budgetCents !== undefined && { budgetCents: request.budgetCents }), ...(request.dueAt && { dueAt: request.dueAt }) };
  if (!value.title || !value.objective || !value.scope.length || !value.acceptanceCriteria.length ||
    [...value.scope, ...value.acceptanceCriteria].some((item) => !item)) throw new SmartTeamDispatchError("invalid_request");
  return value;
}

function shanghaiDayEnd(value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new SmartTeamDispatchError("invalid_request");
  const parsed = new Date(`${value}T15:59:59.999Z`);
  if (!Number.isFinite(parsed.valueOf()) || !parsed.toISOString().startsWith(`${value}T`)) throw new SmartTeamDispatchError("invalid_request");
  return parsed;
}

const monthPattern = /^(0[1-9]|1[0-2])月$/;
const yearPattern = /^[1-9][0-9]{3}$/;
const visibleMonth = (month: Month | null, projectId: string) => month?.projectId === projectId &&
  month.status === "active" && monthPattern.test(month.name) && yearPattern.test(month.stage);
export const smartTeamDispatchCommandId = (id: string) => `smart-team-dispatch-${id}`;

export async function dispatchSmartTeamTask(actor: ProjectActor, raw: SmartTeamDispatchRequest, deps: SmartTeamDispatchDependencies = defaults) {
  const access = await deps.authorize(actor);
  if (!access) throw new SmartTeamDispatchError("forbidden");
  const request = normalizeRequest(raw);
  const dueAt = shanghaiDayEnd(request.dueAt);
  const id = smartTeamIdentityDigest("run", JSON.stringify([actor.projectId, actor.userId, request.commandId]));
  const checksum = createHash("sha256").update(JSON.stringify(request)).digest("hex");
  const result = (receipt: Receipt) => {
    if (receipt.checksum !== checksum) throw new SmartTeamDispatchError("command_conflict");
    return { id: receipt.id, taskId: receipt.taskId };
  };
  const prior = await deps.readReceipt(actor.projectId, id);
  if (prior) return result(prior);
  const [month, team, live] = await Promise.all([
    deps.milestone(actor.projectId, request.milestoneId), deps.team(actor.projectId, request.teamId, request.expectedTeamVersion), deps.members(actor.projectId),
  ]);
  if (!visibleMonth(month, actor.projectId)) throw new SmartTeamDispatchError("invalid_milestone");
  if (!team || team.latestVersion !== request.expectedTeamVersion) throw new SmartTeamDispatchError("team_version_changed");
  if (!manualTrialRolesAreSeparated(team.definition) || validateSmartTeamDefinition(team.definition, live).length || team.definition.steps.some((step) =>
    step.kind === "platform" && !live.readyPlatformStepKeys?.has(step.key))) throw new SmartTeamDispatchError("executor_not_configured");
  const state = createSmartTeamRun({ version: request.expectedTeamVersion, definition: team.definition, now: deps.now().toISOString() });
  if (inspectSmartTeamRun(state, live).status === "blocked") throw new SmartTeamDispatchError("executor_not_configured");
  return result(await deps.create({ actor, spaceId: access.spaceId, id, checksum, state, request, ...(dueAt && { dueAt }) }));
}

const persistence = smartTeamPersistence(prisma);
const taskSelect = { aggregateId: true, aggregateType: true, status: true } as const;
export async function readSmartTeamDispatchReceipt(projectId: string, id: string): Promise<Receipt | null> {
  const row = await prisma.smartTeamRunRecord.findFirst({ where: { id, definition: { projectDigest: smartTeamIdentityDigest("project", projectId) } },
    select: { taskDigest: true, requestChecksum: true } });
  if (!row) return null;
  const command = await prisma.commandReceipt.findUnique({ where: { id: smartTeamDispatchCommandId(id) }, select: taskSelect });
  if (command?.status !== "completed" || command.aggregateType !== "task" || smartTeamIdentityDigest("task", command.aggregateId) !== row.taskDigest) {
    throw new Error("Invalid smart-team dispatch receipt");
  }
  return { id, taskId: command.aggregateId, checksum: row.requestChecksum };
}

export async function getSmartTeamLivePolicy(projectId: string): Promise<SmartTeamPublishPolicy & SmartTeamRunLivePolicy> {
  const members = await listSmartTeamProjectMembers(projectId);
  return { eligibleHumanIds: new Set(members.filter((entry) => entry.kind === "human" && entry.ready).map((entry) => entry.id)),
    readyExecutorIds: new Set(members.filter((entry) => entry.kind === "agent" && entry.ready).map((entry) => entry.id)),
    readyPlatformStepKeys: new Set() };
}

const defaults: SmartTeamDispatchDependencies = {
  now: () => new Date(),
  async authorize(actor) {
    try { await assertCanWriteProject(actor); }
    catch (error) {
      if (error instanceof Error && ["Project not found", "Invalid project space", "Invalid space ownership", "Project access denied", "Project write access denied"].includes(error.message)) return null;
      throw error;
    }
    const project = await prisma.project.findUnique({ where: { id: actor.projectId }, select: { spaceId: true } });
    return project?.spaceId ? { spaceId: project.spaceId } : null;
  },
  async milestone(projectId, milestoneId) {
    const month = await prisma.milestone.findFirst({ where: { id: milestoneId, projectId, stage: { projectId } },
      select: { name: true, status: true, projectId: true, stage: { select: { name: true } } } });
    if (!month) return null;
    if (1 !== await prisma.milestone.count({ where: { name: month.name, projectId, stage: { projectId, name: month.stage.name }, status: "active" } })) return null;
    return { ...month, stage: month.stage.name };
  },
  async team(projectId, teamId, version) {
    const [draft, published] = await Promise.all([persistence.find(projectId, teamId), persistence.getPublished(projectId, teamId, version)]);
    return draft && published && { latestVersion: draft.publishedVersion, definition: published.definition };
  },
  members: getSmartTeamLivePolicy,
  readReceipt: readSmartTeamDispatchReceipt,
  async create(input) {
    const { actor, request, id, spaceId, state } = input;
    const contentMarkdown = `## 目标\n\n${request.objective}\n\n## 范围\n\n${request.scope.map((entry) => `- ${entry}`).join("\n")}\n\n## 验收标准\n\n${request.acceptanceCriteria.map((entry) => `- ${entry}`).join("\n")}`;
    const commandId = smartTeamDispatchCommandId(id);
    const memberKeys = new Set(state.definition.roles.filter(({ kind }) => kind === "human").flatMap(({ memberIds }) => memberIds));
    const humanIds = await resolveSmartTeamHumanUserIds(actor.projectId, memberKeys);
    if (humanIds.length !== memberKeys.size) throw new SmartTeamDispatchError("executor_not_configured");
    try {
      await createUserTask({ actor: { type: "user", id: actor.userId }, commandId, correlationId: commandId,
        payload: { spaceId, projectId: actor.projectId, milestoneId: request.milestoneId, title: request.title, contentMarkdown,
          objective: request.objective, priority: request.priority, assigneeUserId: actor.userId,
          scopePolicy: { smartTeamRunId: id }, acceptanceMode: "human", ...(input.dueAt && { dueAt: input.dueAt }),
          ...(request.budgetCents !== undefined && { budgetPolicy: { currency: "CNY", maxCostCents: request.budgetCents } }) } }, {
        ...userTaskCommandDependencies,
        execute: (command) => {
          requireUserTaskWrites();
          return executeTaskCommand({ ...command, persist: async (taskTx) => {
            const tx = taskTx as TaskCommandTx & Pick<Prisma.TransactionClient, "smartTeamRunRecord" | "smartTeamDefinitionRecord">;
            const version = await tx.smartTeamDefinitionRecord.findFirst({ where: { id: request.teamId, projectDigest: smartTeamIdentityDigest("project", actor.projectId),
              publishedVersion: request.expectedTeamVersion }, select: { id: true } });
            if (!version) throw new SmartTeamDispatchError("team_version_changed");
            const saved = await command.persist(taskTx);
            for (const userId of humanIds) {
              if (userId !== actor.userId) await tx.taskMember.upsert({ where: { taskId_userId: { taskId: command.taskId, userId } },
                create: { id: smartTeamIdentityDigest("task", JSON.stringify([command.taskId, userId, "member"])), taskId: command.taskId, userId, role: "participant" }, update: {} });
            }
            await tx.smartTeamRunRecord.create({ data: { id, definitionId: request.teamId,
              taskDigest: smartTeamIdentityDigest("task", command.taskId), publishedVersion: state.version,
              stateRevision: state.revision, state: JSON.parse(JSON.stringify(state)) as Prisma.InputJsonObject, requestChecksum: input.checksum } });
            return saved;
          } });
        },
      });
    } catch (error) {
      // A simultaneous transaction may win the unique command receipt; only its verified scoped result is safe to reuse.
      const prior = await readSmartTeamDispatchReceipt(actor.projectId, id);
      if (prior) return prior;
      throw error;
    }
    const receipt = await readSmartTeamDispatchReceipt(actor.projectId, id);
    if (!receipt) throw new Error("Smart-team run was not persisted");
    return receipt;
  },
};

export async function listSmartTeamDispatchForm(projectId: string, teamIds: readonly string[]) {
  const [milestones, live] = await Promise.all([
    prisma.milestone.findMany({ where: { projectId, status: "active", stage: { projectId } },
      select: { id: true, name: true, stage: { select: { name: true } } }, orderBy: [{ stage: { sortOrder: "desc" } }, { sortOrder: "desc" }] }), getSmartTeamLivePolicy(projectId),
  ]);
  const options = milestones.filter((item) => yearPattern.test(item.stage.name) && monthPattern.test(item.name))
    .map((item) => ({ id: item.id, name: `${item.stage.name} / ${item.name}` }));
  const counts = new Map<string, number>();
  for (const { name } of options) counts.set(name, (counts.get(name) ?? 0) + 1);
  const teams = (await persistence.list(projectId)).filter((item) => teamIds.includes(item.id) && item.publishedVersion > 0);
  const selected = await Promise.all(teams.map(async (team) => {
    const version = await persistence.getPublished(projectId, team.id, team.publishedVersion);
    if (!version) return null;
    return { id: team.id, name: version.definition.name, version: version.version,
      ready: manualTrialRolesAreSeparated(version.definition) && !validateSmartTeamDefinition(version.definition, live).length &&
        !version.definition.steps.some((step) => step.kind === "platform" && !live.readyPlatformStepKeys?.has(step.key)),
      roleNames: version.definition.roles.map((role) => role.name),
      workflowPreview: version.definition.steps.map(({ name, kind }) => ({ name, kind })) };
  }));
  return { milestones: options.filter((item) => counts.get(item.name) === 1), teams: selected.filter((item) => item !== null) };
}
