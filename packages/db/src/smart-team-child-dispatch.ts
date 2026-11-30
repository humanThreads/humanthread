import type { Prisma, PrismaClient } from "@prisma/client";
import { smartTeamWorkerAttemptKey, type SmartTeamRun } from "@humanthread/orchestration-core";
import { fingerprintJsonValue, parsePublishedLoopVersionGraph } from "./loop-runtime";
import { OrchestrationPersistenceError } from "./orchestration-events";
import { prisma } from "./prisma";
import { smartTeamIdentityDigest } from "./smart-team-persistence";
import { executeTaskCommand, type TaskCommandDb, type TaskCommandTx } from "./tasks/command-repository";

export interface ReserveSmartTeamChildInput {
  projectId: string; parentTaskId: string; parentRunId: string; stepKey: string; round: number; attempt: number;
  executorId: string; bindingId: string; loopVersionId: string; now: Date;
}
export type SmartTeamChildReservationResult = { reserved: false; reason: string } | { reserved: true; duplicate: boolean; childTaskId: string; taskShortId: string };
const record = (value: unknown): Record<string, unknown> | null => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

/** Internal preparation only. It creates no Loop, leases no Worker and never changes the parent's human acceptance/publication status. */
export async function reserveSmartTeamChildTask(input: ReserveSmartTeamChildInput, dependencies: { db?: PrismaClient } = {}): Promise<SmartTeamChildReservationResult> {
  if (!/^[a-f0-9]{32}$/.test(input.parentRunId) || !/^[a-f0-9]{32}$/.test(input.executorId) || !/^[a-z][a-z0-9-]{0,63}$/.test(input.stepKey) ||
    ![input.projectId, input.parentTaskId, input.bindingId, input.loopVersionId].every((text) => typeof text === "string" && text.length > 0 && text.length <= 96 && text.trim() === text) ||
    ![input.round, input.attempt].every((number) => Number.isSafeInteger(number) && number > 0) || !Number.isFinite(input.now.getTime())) throw new Error("Invalid smart-team child reservation");
  const db = dependencies.db ?? prisma;
  return db.$transaction(async (tx): Promise<SmartTeamChildReservationResult> => {
    const reject = (reason: string): SmartTeamChildReservationResult => ({ reserved: false, reason });
    const [parent, row, binding, projectScope] = await Promise.all([
      tx.task.findUnique({ where: { id: input.parentTaskId } }),
      tx.smartTeamRunRecord.findFirst({ where: { id: input.parentRunId, taskDigest: smartTeamIdentityDigest("task", input.parentTaskId), definition: { projectDigest: smartTeamIdentityDigest("project", input.projectId) } } }),
      tx.projectLoopBinding.findFirst({ where: { id: input.bindingId, projectId: input.projectId }, include: { activeVersion: true, loopDefinition: true } }),
      tx.project.findUnique({ where: { id: input.projectId }, select: { id: true, spaceId: true, teamId: true } }),
    ]);
    if (!parent || parent.id !== input.parentTaskId || parent.projectId !== input.projectId || !parent.milestoneId ||
      !projectScope || projectScope.id !== input.projectId || projectScope.spaceId !== parent.spaceId || projectScope.teamId !== parent.teamId ||
      !["todo", "in_progress", "in_review"].includes(parent.statusCategory) || record(parent.scopePolicy)?.smartTeamRunId !== input.parentRunId ||
      !row || row.id !== input.parentRunId || row.taskDigest !== smartTeamIdentityDigest("task", input.parentTaskId)) return reject("parent_not_active");
    const state = row.state as unknown as SmartTeamRun;
    if (!state || state.schemaVersion !== 1 || state.version !== row.publishedVersion || state.revision !== row.stateRevision || !Array.isArray(state.steps) || !Array.isArray(state.definition?.steps) ||
      !Array.isArray(state.definition.roles) || state.steps.length !== state.definition.steps.length || !state.definition.steps.every((step, index) => state.steps[index]?.key === step.key)) return reject("invalid_parent_state");
    const graphStep: SmartTeamRun["definition"]["steps"][number] | undefined = state.definition.steps.find((step) => step.key === input.stepKey);
    const step = state.steps.find((step) => step.key === input.stepKey);
    const role = state.definition.roles.find((role) => role.key === graphStep?.roleKey);
    if (state.phase !== "active" || step?.status !== "queued" || step.round !== input.round || step.attempt !== input.attempt || step.assigneeId ||
      graphStep?.kind !== "agent" || role?.kind !== "agent" || !role.memberIds.includes(input.executorId)) return reject("step_not_dispatchable");
    if (!binding || binding.id !== input.bindingId || binding.projectId !== input.projectId || binding.status !== "enabled" || binding.activeVersionId !== input.loopVersionId ||
      binding.activeVersion.id !== input.loopVersionId || binding.activeVersion.status !== "published" || binding.activeVersion.loopDefinitionId !== binding.loopDefinitionId ||
      binding.loopDefinition.id !== binding.loopDefinitionId || binding.loopDefinition.spaceId !== parent.spaceId || binding.loopDefinition.status === "archived" || binding.loopDefinition.scope !== "task" ||
      !Array.isArray(binding.allowedAgentProfileIds) || !Array.isArray(binding.allowedProviders)) return reject("executor_not_configured");
    const profiles = await tx.agentProfile.findMany({ where: { id: { in: binding.allowedAgentProfileIds.filter((id): id is string => typeof id === "string") }, spaceId: parent.spaceId, status: "active" },
      select: { id: true, spaceId: true, status: true, provider: true } });
    const profile = profiles.find((profile) => smartTeamIdentityDigest("agent", profile.id) === input.executorId);
    if (!profile || profile.spaceId !== parent.spaceId || profile.status !== "active" || !binding.allowedAgentProfileIds.includes(profile.id) || !binding.allowedProviders.includes(profile.provider)) return reject("executor_not_configured");
    let graph;
    try { graph = parsePublishedLoopVersionGraph(binding.activeVersion.graph); } catch { return reject("invalid_execution_contract"); }
    const start = graph.nodes.find((node) => node.type === "start");
    const action = graph.nodes.find((node) => node.type === "agent_action");
    const end = graph.nodes.find((node) => node.type === "end");
    if (graph.nodes.length !== 3 || !start || !action || !end || graph.edges.length !== 2 ||
      !graph.edges.some((edge) => edge.source === start.key && edge.target === action.key && edge.kind === "normal" && edge.outcome === "success") ||
      !graph.edges.some((edge) => edge.source === action.key && edge.target === end.key && edge.kind === "normal" && edge.outcome === "success")) return reject("invalid_execution_contract");
    const schema = record(action.outputSchema);
    const properties = record(schema?.properties);
    const required = schema?.required;
    const keys: readonly string[] = graphStep.outputs;
    if (!keys.length || keys.length > 8 || new Set(keys).size !== keys.length || !schema || schema.type !== "object" || schema.additionalProperties !== false || !properties || !Array.isArray(required) ||
      Object.keys(properties).length !== keys.length || required.length !== keys.length || !keys.every((key) => required.includes(key) && record(properties[key])?.type === "string")) return reject("invalid_execution_contract");
    if (!graphStep.dependsOn.every((key) => state.steps.find((entry) => entry.key === key)?.status === "succeeded")) return reject("input_evidence_unavailable");
    const ancestors = new Set<string>();
    const pending = [...graphStep.dependsOn];
    for (const key of pending) {
      if (ancestors.has(key)) continue;
      ancestors.add(key);
      pending.push(...(state.definition.steps.find((entry) => entry.key === key)?.dependsOn ?? []));
    }
    const evidence = state.steps.filter((entry) => ancestors.has(entry.key) && entry.status === "succeeded").flatMap((entry) => {
      const attempt = entry.attempts.at(-1);
      return attempt?.status === "succeeded" && attempt.round === entry.round && attempt.attempt === entry.attempt && attempt.invalidatedByRound === undefined ? attempt.outputs : [];
    });
    const inputReferences = graphStep.inputs.map((key) => [...evidence].reverse().find((proof) => proof.key === key));
    if (inputReferences.some((proof) => !proof)) return reject("input_evidence_unavailable");
    const identity = smartTeamWorkerAttemptKey(input);
    const childTaskId = smartTeamIdentityDigest("task", `execution-child:${identity}`);
    const scope = { smartTeamWorkerAttemptKey: identity, smartTeamParentRunId: input.parentRunId, definitionId: row.definitionId, teamVersion: state.version,
      stepKey: input.stepKey, round: input.round, attempt: input.attempt, executorId: input.executorId, agentProfileId: profile.id, bindingId: binding.id,
      bindingVersion: binding.version, loopVersionId: input.loopVersionId, loopChecksum: binding.activeVersion.checksum, nodeKey: action.key,
      expectedKeys: [...keys], inputReferences };
    // Frozen content is part of the idempotency identity; changing a target cannot repurpose an existing execution child.
    const members = await tx.taskMember.findMany({ where: { taskId: parent.id }, select: { userId: true, role: true } });
    const memberRoles = new Map(members.map((member) => [member.userId, member.role === "participant" ? "participant" : "follower"]));
    memberRoles.set(parent.createdById, "participant");
    if (parent.assigneeUserId) memberRoles.set(parent.assigneeUserId, "participant");
    const accessSnapshot = { teamId: parent.teamId, spaceId: parent.spaceId, createdById: parent.createdById, assigneeUserId: parent.assigneeUserId, visibility: parent.visibility,
      members: [...memberRoles].sort(([left], [right]) => left.localeCompare(right)), priority: parent.priority, dueAt: parent.dueAt?.toISOString() ?? null, budgetPolicy: parent.budgetPolicy };
    const checksum = fingerprintJsonValue({ scope, accessSnapshot, parentTitle: parent.title, parentDescription: parent.contentMarkdown, milestoneId: parent.milestoneId });
    const prior = await tx.task.findUnique({ where: { id: childTaskId } });
    if (prior) {
      return prior.projectId === input.projectId && prior.parentTaskId === parent.id && record(prior.scopePolicy)?.reservationChecksum === checksum && !!prior.shortId
        ? { reserved: true, duplicate: true, childTaskId, taskShortId: prior.shortId }
        : reject("reservation_conflict");
    }
    let taskShortId = "";
    const commandId = `st-child-${identity}`;
    await executeTaskCommand({ db: { $transaction: (operation) => operation(tx as unknown as TaskCommandTx) } as TaskCommandDb, taskId: parent.id,
      command: { commandId, correlationId: `smart-team:${input.parentRunId}`, expectedVersion: parent.version, issuedAt: input.now,
        actor: { type: "system", id: "smart-team-execution" }, payload: { childTaskId, checksum } },
      eventType: "task.smart_team_child_reserved", eventPayload: { childTaskId, parentRunId: input.parentRunId, projectId: input.projectId, attemptKey: identity },
      activity: { id: commandId, type: "smart_team_child_reserved", actorType: "system", message: `智能团队工序「${graphStep.name}」已预留独立执行子任务` },
      async persist() {
        // This locks the unchanged parent state against pause/rework while the child is inserted. Task version also fences parallel writers.
        const fence = await tx.smartTeamRunRecord.updateMany({ where: { id: row.id, stateRevision: row.stateRevision, publishedVersion: row.publishedVersion, taskDigest: row.taskDigest }, data: { updatedAt: input.now } });
        if (fence.count !== 1) throw new OrchestrationPersistenceError("version_conflict", "Smart-team parent run changed before child reservation");
        const changed = await tx.task.updateMany({ where: { id: parent.id, projectId: input.projectId, version: parent.version, statusCategory: parent.statusCategory }, data: { version: { increment: 1 } } });
        if (changed.count !== 1) throw new OrchestrationPersistenceError("version_conflict", "Smart-team parent task changed before child reservation");
        const project = await tx.project.update({ where: { id: input.projectId }, data: { nextTaskNumber: { increment: 1 } }, select: { id: true, shortCode: true, nextTaskNumber: true } });
        if (!project.shortCode) throw new Error("Project task short code is required for execution child");
        const taskNumber = project.nextTaskNumber - 1;
        taskShortId = `${project.shortCode}${taskNumber}`;
        const content = `## 目标\n\n${parent.title}：${graphStep.name}\n\n## 父任务说明\n\n${parent.contentMarkdown}\n\n## 交付物\n\n${keys.map((key) => `- ${key}：结构化文本证据`).join("\n")}\n\n本工序交付后交由父任务门禁核验；人工验收不会自动发布。`;
        await tx.task.create({ data: { id: childTaskId, projectId: input.projectId, parentTaskId: parent.id, teamId: parent.teamId, spaceId: parent.spaceId, createdById: parent.createdById,
          title: `${graphStep.name} · ${parent.title}`.slice(0, 191), description: content, contentMarkdown: content, objective: `${parent.title}：${graphStep.name}`, milestoneId: parent.milestoneId,
          visibility: parent.visibility, assigneeUserId: parent.assigneeUserId, queuePosition: 0, executorType: "human", status: "pending", statusCategory: "todo", priority: parent.priority,
          acceptanceMode: "human", executionMode: "manual", publicationStatus: "unreleased", taskNumber, shortId: taskShortId, dueAt: parent.dueAt, version: 1,
          ...(parent.budgetPolicy !== null && { budgetPolicy: parent.budgetPolicy as Prisma.InputJsonValue }), scopePolicy: json({ ...scope, reservationChecksum: checksum }) } });
        await tx.taskMember.createMany({ data: [...memberRoles].map(([userId, role]) => ({ id: smartTeamIdentityDigest("task", JSON.stringify([childTaskId, userId, "member"])), taskId: childTaskId, userId, role })) });
        return { rows: 1, result: { childTaskId, taskShortId, checksum } };
      },
    });
    return { reserved: true, duplicate: false, childTaskId, taskShortId };
  });
}
