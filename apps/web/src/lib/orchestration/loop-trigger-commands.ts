import { createHash } from "node:crypto";
import {
  assertCanDispatchTaskAgent,
  assertCanWriteProject,
  createGraphLoopRun,
  createGatewayTaskIntent,
  derivedPersistenceId,
  gatewayCompanyDigest,
  gatewayProjectDigest,
  invalidateLoopRunAgentLeases,
  prisma,
  readPublishedLoopVersionsForProject,
  snapshotBindingGrants,
  type CreateGraphLoopRunInput,
} from "@humanthread/db";
import {
  buildLoopTriggerIdentity,
  isLoopGraphEnabled,
  readLoopGraphFeatureFlags,
  resolvePublishedRunGraphSnapshot,
  resolveLoopTriggerSnapshots,
  type LoopExecutionTarget,
  type LoopGraphFeatureFlags,
  type SnapshotLoopVersionInput,
  type SnapshotLoopVersionInputV2,
} from "@humanthread/orchestration-core";
import {
  isAgentProvider,
  projectLoopGroupConfigSchema,
  projectResourcePolicyDigest,
  type OrchestrationActor,
} from "@humanthread/shared";
import { assignTaskBranch } from "../tasks/task-branch-command";
import { isSmartTeamTaskScope } from "../tasks/smart-team-task-scope";

type PublishedSnapshotLoopVersionInput = SnapshotLoopVersionInput | SnapshotLoopVersionInputV2;

export type TaskLoopExecutionTarget =
  | { type: "execution_gateway" }
  | { type: "local_agent"; agentProfileId: string }
  | { type: "linux_worker_pool"; workerPoolId: string };

interface LoopTriggerCommandDependencies {
  flags: LoopGraphFeatureFlags;
  now(): Date;
  assertCanWriteProject(input: { userId: string; projectId: string }): Promise<unknown>;
  readEnabledBinding(bindingId: string, projectId: string): Promise<unknown>;
  readPublishedVersions(projectId: string): Promise<PublishedSnapshotLoopVersionInput[]>;
  snapshotBindingGrants(input: { bindingId: string; now: Date }): Promise<unknown[]>;
  createGraphLoopRun(input: CreateGraphLoopRunInput): ReturnType<typeof createGraphLoopRun>;
}

export const loopTriggerBindingSelect = {
  id: true,
  projectId: true,
  loopDefinitionId: true,
  activeVersionId: true,
  status: true,
  version: true,
  bindingRole: true,
  createdByUserId: true,
  triggerPolicy: true,
  parameterOverrides: true,
  notificationPolicy: true,
  automationGrantIds: true,
  allowedAgentProfileIds: true,
  allowedProviders: true,
  workerStageConfigurations: true,
  project: {
    select: {
      id: true,
      name: true,
      shortCode: true,
      companyId: true,
      workerPoolId: true,
      resourcePolicy: true,
      workerRepositoryUrl: true,
      workerBranchPolicy: true,
      environmentConfiguration: true,
    },
  },
  activeVersion: {
    select: {
      id: true,
      status: true,
      maxStages: true,
      maxRepeatCount: true,
      platformMaxTransitions: true,
    },
  },
  loopDefinition: {
    select: {
      scope: true,
      latestPublishedVersion: {
        select: {
          id: true,
          status: true,
          maxStages: true,
          maxRepeatCount: true,
          platformMaxTransitions: true,
        },
      },
    },
  },
} as const;

const defaultDependencies: LoopTriggerCommandDependencies = {
  flags: readLoopGraphFeatureFlags(process.env),
  now: () => new Date(),
  assertCanWriteProject: (input) => assertCanWriteProject(input),
  readEnabledBinding: (bindingId, projectId) => prisma.projectLoopBinding.findFirst({
    where: { id: bindingId, projectId, status: "enabled" },
    select: loopTriggerBindingSelect,
  }),
  readPublishedVersions: (projectId) => readPublishedLoopVersionsForProject(projectId),
  snapshotBindingGrants: (input) => snapshotBindingGrants(input),
  createGraphLoopRun: (input) => createGraphLoopRun(input),
};

interface TaskLoopTriggerCommandDependencies {
  readExistingTaskLoopRunByTaskCommand(input: {
    projectId: string;
    taskId: string;
    sourceEventId: string;
  }): Promise<TriggeredTaskLoop | null>;
  flags: LoopGraphFeatureFlags;
  now(): Date;
  cancelSupersededTaskRuns(input: {
    taskId: string;
    excludeRunId: string;
    now: Date;
    actor: OrchestrationActor;
  }): Promise<void>;
  assertCanDispatchTask(input: { userId: string; taskId: string }): Promise<unknown>;
  readTask(taskId: string): Promise<{
    id: string;
    projectId: string | null;
    version: number;
    createdAt: Date;
    taskNumber: number | null;
    shortId: string | null;
    taskBranch: string | null;
    developmentTemplateKey: string | null;
    developmentTemplateKind: string | null;
    productionBranch: string | null;
    stagingBranch: string | null;
    loopGroupConfig?: unknown;
    scopePolicy?: unknown;
  } | null>;
  assignTaskBranch(input: {
    actor: { type: "user"; id: string };
    commandId: string;
    correlationId: string;
    taskId: string;
    expectedVersion: number;
  }): Promise<{ taskId: string; taskBranch: string; version: number }>;
  readEnabledTaskBinding(projectId: string, bindingId?: string): Promise<unknown>;
  resolveExecutionTarget(input: {
    projectId: string;
    target: TaskLoopExecutionTarget;
  }): Promise<LoopExecutionTarget>;
  readPublishedVersions(projectId: string): Promise<PublishedSnapshotLoopVersionInput[]>;
  snapshotBindingGrants(input: { bindingId: string; now: Date }): Promise<unknown[]>;
  createGraphLoopRun(input: CreateGraphLoopRunInput): ReturnType<typeof createGraphLoopRun>;
  resolveGatewayProjectRoute?(input: { projectId: string }): Promise<{
    companyId: string;
    haGroupId: string;
  } | null>;
  createGatewayTaskIntent?(input: Parameters<typeof createGatewayTaskIntent>[0]): ReturnType<typeof createGatewayTaskIntent>;
}

type GatewayIntentTask = {
  id: string;
  projectId: string | null;
  shortId: string;
};

type TriggeredTaskLoop = { id: string; engineKind: string | null };

const taskLoopDependencies: TaskLoopTriggerCommandDependencies = {
  readExistingTaskLoopRunByTaskCommand,
  flags: readLoopGraphFeatureFlags(process.env),
  now: () => new Date(),
  cancelSupersededTaskRuns: (input) => cancelSupersededTaskRuns(input),
  assertCanDispatchTask: (input) => assertCanDispatchTaskAgent(input),
  readTask: async (taskId) => {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: {
        id: true,
        projectId: true,
        version: true,
        createdAt: true,
        taskNumber: true,
        shortId: true,
        taskBranch: true,
        scopePolicy: true,
        project: {
          select: {
            developmentTemplateKey: true,
            developmentTemplate: { select: { kind: true } },
            productionBranch: true,
            stagingBranch: true,
            loopGroupConfig: true,
          },
        },
      },
    });
    return task ? {
      id: task.id,
      projectId: task.projectId,
      version: task.version,
      createdAt: task.createdAt,
      taskNumber: task.taskNumber,
      shortId: task.shortId,
      taskBranch: task.taskBranch,
      scopePolicy: task.scopePolicy,
      developmentTemplateKey: task.project?.developmentTemplateKey ?? null,
      developmentTemplateKind: task.project?.developmentTemplate?.kind ?? null,
      productionBranch: task.project?.productionBranch ?? null,
      stagingBranch: task.project?.stagingBranch ?? null,
      loopGroupConfig: task.project?.loopGroupConfig ?? null,
    } : null;
  },
  assignTaskBranch: (input) => assignTaskBranch(input),
  readEnabledTaskBinding: (projectId, bindingId) => prisma.projectLoopBinding.findFirst({
    where: {
      projectId,
      ...(bindingId ? { id: bindingId } : { bindingRole: "task_development" }),
      status: "enabled",
      loopDefinition: { scope: "project" },
    },
    select: loopTriggerBindingSelect,
  }),
  resolveExecutionTarget: async ({ projectId, target }) => {
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { spaceId: true, ownerType: true, ownerUserId: true, companyId: true },
    });
    if (!project?.spaceId) throw validationError("Project execution resource is unavailable");
    if (target.type === "local_agent") {
      const profile = await prisma.agentProfile.findFirst({
        where: { id: target.agentProfileId, spaceId: project.spaceId, status: "active" },
        select: { id: true, name: true, provider: true },
      });
      if (!profile || !isAgentProvider(profile.provider)) {
        throw validationError("Selected Local Agent is unavailable");
      }
      return { type: "local_agent", agentProfileId: profile.id, profileDisplayName: profile.name, provider: profile.provider };
    }
    if (target.type !== "linux_worker_pool") throw validationError("Selected execution target is unavailable");
    const scope = project.ownerType === "personal" && project.ownerUserId && !project.companyId
      ? { ownerUserId: project.ownerUserId, companyId: null }
      : project.ownerType === "company" && project.companyId && !project.ownerUserId
        ? { ownerUserId: null, companyId: project.companyId }
        : null;
    if (!scope) throw validationError("Project Worker resource scope is invalid");
    const pool = await prisma.workerPool.findFirst({
      where: { id: target.workerPoolId, ...scope, status: "active", revokedAt: null },
      select: {
        id: true,
        displayName: true,
        maxConcurrentRuns: true,
        sessions: {
          where: { status: "active", revokedAt: null, expiresAt: { gt: new Date() } },
          select: {
            requestedConcurrency: true,
            lastSeenAt: true,
            linuxRuns: {
              where: { status: { in: ["claimed", "starting", "running", "waiting_approval"] } },
              select: { id: true },
            },
          },
        },
      },
    });
    if (!pool) throw validationError("Selected Linux Worker Pool is unavailable");
    const freshSessions = pool.sessions.filter((session) => (
      session.lastSeenAt !== null && session.lastSeenAt.getTime() >= Date.now() - 60_000
    ));
    const capacity = Math.min(pool.maxConcurrentRuns, freshSessions.reduce((total, session) => total + session.requestedConcurrency, 0));
    const currentRuns = freshSessions.reduce((total, session) => total + session.linuxRuns.length, 0);
    if (capacity <= currentRuns) throw validationError("Selected Linux Worker Pool has no available capacity");
    return {
      type: "linux_worker_pool",
      workerPoolId: pool.id,
      poolDisplayName: pool.displayName,
      pool: {
        id: pool.id,
        ownerType: project.ownerType === "company" ? "company" as const : "personal" as const,
        displayName: pool.displayName,
        status: "active",
        health: freshSessions.length > 0 ? "idle" : "offline",
        maxConcurrentRuns: pool.maxConcurrentRuns,
        currentRuns,
        capacity,
      },
    };
  },
  readPublishedVersions: (projectId) => readPublishedLoopVersionsForProject(projectId),
  snapshotBindingGrants: (input) => snapshotBindingGrants(input),
  createGraphLoopRun: (input) => createGraphLoopRun(input),
  resolveGatewayProjectRoute: async ({ projectId }) => {
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { companyId: true, ownerType: true, ownerUserId: true },
    });
    if (!project?.companyId || project.ownerType !== "company" || project.ownerUserId) return null;
    const bindings = await prisma.gatewayProjectBinding.findMany({
      where: {
        companyDigest: gatewayCompanyDigest(project.companyId),
        projectDigest: gatewayProjectDigest(projectId),
        status: "active",
      },
      take: 2,
    });
    if (bindings.length === 0) return null;
    if (bindings.length > 1) {
      throw Object.assign(new Error("项目存在多个活动执行网关绑定"), {
        code: "gateway_project_binding_ambiguous",
      });
    }
    return {
      companyId: project.companyId,
      haGroupId: String(bindings[0]!.haGroupId),
    };
  },
  createGatewayTaskIntent: (input) => createGatewayTaskIntent(input),
};

export async function triggerProjectLoop(input: {
  actorUserId: string;
  projectId: string;
  bindingId: string;
  commandId: string;
  payload: Record<string, unknown>;
}, dependencies: LoopTriggerCommandDependencies = defaultDependencies) {
  await dependencies.assertCanWriteProject({ userId: input.actorUserId, projectId: input.projectId });
  if (!isLoopGraphEnabled(dependencies.flags)) {
    throw policyDenied("Graph Loop rollout is not enabled");
  }

  const binding = await dependencies.readEnabledBinding(input.bindingId, input.projectId);
  if (!binding) throw notFound("Enabled Loop binding not found");
  const snapshots = resolveLoopTriggerSnapshots(binding);
  const bindingState = binding as { createdByUserId?: unknown; loopDefinition?: { scope?: unknown } };
  if (bindingState.loopDefinition?.scope !== "project") {
    throw policyDenied("Task-scoped Loop bindings must be started from a Task");
  }
  const createdByUserId = typeof bindingState.createdByUserId === "string"
    ? bindingState.createdByUserId.trim()
    : "";
  if (!createdByUserId) {
    throw Object.assign(new Error("Loop binding creator is invalid"), { code: "validation_failed" });
  }
  const bindingSnapshot = { ...snapshots.bindingSnapshot, createdByUserId };
  if (
    snapshots.bindingSnapshot.projectId !== input.projectId
    || snapshots.bindingSnapshot.id !== input.bindingId
  ) {
    throw notFound("Enabled Loop binding not found");
  }
  if (
    snapshots.bindingSnapshot.status !== "enabled"
    || !snapshots.policySnapshot.triggerPolicy.manual
  ) {
    throw policyDenied("Manual Loop triggering is not enabled for this binding");
  }
  const occurredAt = dependencies.now();
  const grants = await dependencies.snapshotBindingGrants({
    bindingId: snapshots.bindingSnapshot.id,
    now: occurredAt,
  });
  const runGraphSnapshot = resolvePublishedRunGraphSnapshot({
    rootLoopVersionId: snapshots.bindingSnapshot.activeVersionId,
    versions: await dependencies.readPublishedVersions(input.projectId),
  });
  if (!bindingSnapshot.workerExecution && runGraphSnapshot.loopVersions.some(({ graph }) =>
    graph.nodes.some((node) => node.type === "platform_action" && node.executionTarget === "worker"))) {
    throw validationError("此 Loop 包含 Worker 同步节点，请配置 Linux Worker");
  }

  const identity = buildLoopTriggerIdentity({
    bindingId: snapshots.bindingSnapshot.id,
    triggerType: "manual",
    sourceEventId: input.commandId,
  });
  return dependencies.createGraphLoopRun({
    id: identity.runId,
    triggerReceiptId: identity.triggerReceiptId,
    bindingId: snapshots.bindingSnapshot.id,
    triggerType: "manual",
    sourceEventId: input.commandId,
    commandId: input.commandId,
    projectId: input.projectId,
    loopVersionId: snapshots.bindingSnapshot.activeVersionId,
    inputSnapshot: input.payload,
    bindingSnapshot,
    policySnapshot: snapshots.policySnapshot,
    grantSnapshot: grantSnapshot(grants),
    runGraphSnapshot,
    budgetSnapshot: snapshots.budgetSnapshot,
    occurredAt,
    correlationId: `project:${input.projectId}`,
    actor: { type: "user", id: input.actorUserId },
  });
}

export async function triggerTaskLoop(input: {
  actorUserId: string;
  taskId: string;
  commandId: string;
  bindingId?: string;
  payload: Record<string, unknown>;
  executionTarget?: TaskLoopExecutionTarget;
  /**
   * Aggressive opt-in: when true, a Human Gate whose approval carries exactly
   * one unambiguous platform recommendation is adopted automatically. The
   * choice is frozen into this Run's policy snapshot and never follows later
   * configuration changes.
   */
  autoAdoptRecommendation?: boolean;
}, dependencies: TaskLoopTriggerCommandDependencies = taskLoopDependencies) {
  await dependencies.assertCanDispatchTask({ userId: input.actorUserId, taskId: input.taskId });
  const task = await dependencies.readTask(input.taskId);
  if (!task?.projectId) throw notFound("Task project not found");
  if (isSmartTeamTaskScope(task.scopePolicy)) throw validationError("请从智能团队流转启动工序", "smart_team_execution_required", "从团队任务详情进入流转");
  if (!task.shortId || !Number.isInteger(task.taskNumber)) {
    throw validationError("Task has no platform task number");
  }
  if (!isLoopGraphEnabled(dependencies.flags)) {
    throw policyDenied("Graph Loop rollout is not enabled");
  }
  const binding = await dependencies.readEnabledTaskBinding(task.projectId, input.bindingId);
  if (!binding) throw notFound("Task development Loop is not configured");
  const snapshots = resolveLoopTriggerSnapshots(binding);
  const bindingState = binding as {
    createdByUserId?: unknown;
    bindingRole?: unknown;
    activeVersionId?: unknown;
    loopDefinition?: { scope?: unknown };
  };
  if (bindingState.loopDefinition?.scope !== "project" || bindingState.bindingRole === "milestone_release") {
    throw validationError("Task execution must start from the Project task-development Loop");
  }
  const parsedLoopGroup = projectLoopGroupConfigSchema.safeParse(task.loopGroupConfig);
  if (input.bindingId) {
    const activeVersionId = typeof bindingState.activeVersionId === "string" ? bindingState.activeVersionId : "";
    if (
      !activeVersionId
      || (parsedLoopGroup.success
        ? !parsedLoopGroup.data.projectLoopVersionIds.includes(activeVersionId)
        : bindingState.bindingRole !== "task_development")
    ) {
      throw validationError("Selected Project task Loop is not in the saved Loop group");
    }
  } else if (bindingState.bindingRole !== "task_development") {
    throw validationError("Task execution must start from the Project task-development Loop");
  }
  const createdByUserId = typeof bindingState.createdByUserId === "string" ? bindingState.createdByUserId.trim() : "";
  if (!createdByUserId) throw validationError("Task development Loop binding creator is invalid");
  const bindingSnapshot = { ...snapshots.bindingSnapshot, createdByUserId };
  const gatewayRoute = await dependencies.resolveGatewayProjectRoute?.({
    projectId: task.projectId,
  }) ?? null;
  if (
    gatewayRoute
    && input.executionTarget?.type !== "execution_gateway"
  ) {
    throw validationError(
      "执行网关绑定的项目必须由网关执行",
      "gateway_execution_target_required",
      "从执行网关中选择 Worker 后重试",
    );
  }
  if (!gatewayRoute && input.executionTarget?.type === "execution_gateway") {
    throw validationError(
      "项目尚未绑定执行网关",
      "gateway_project_binding_required",
      "先在项目设置中绑定执行网关后重试",
    );
  }
  assertRequestedWorkerTarget(bindingSnapshot.workerExecution, input.executionTarget);
  const occurredAt = dependencies.now();
  const fallbackProfileId = bindingSnapshot.allowedAgentProfileIds.length === 1
    && bindingSnapshot.allowedProviders.length === 1
    ? bindingSnapshot.allowedAgentProfileIds[0]
    : null;
  if (!input.executionTarget && !fallbackProfileId) throw validationError("Execution target is required");
  const resolvedExecutionTarget: LoopExecutionTarget | { type: "execution_gateway" } = input.executionTarget?.type === "execution_gateway"
    ? { type: "execution_gateway" }
    : await dependencies.resolveExecutionTarget({
        projectId: task.projectId,
        target: input.executionTarget ?? { type: "local_agent", agentProfileId: fallbackProfileId! },
      });
  if (
    resolvedExecutionTarget.type === "local_agent"
    && (
      !bindingSnapshot.allowedAgentProfileIds.includes(resolvedExecutionTarget.agentProfileId)
      || !bindingSnapshot.allowedProviders.includes(resolvedExecutionTarget.provider)
    )
  ) {
    throw validationError("Selected Local Agent is not allowed by this Loop binding");
  }
  const frozenWorkerExecution = bindingSnapshot.workerExecution;
  if (resolvedExecutionTarget.type === "linux_worker_pool" && (
    !frozenWorkerExecution
    || resolvedExecutionTarget.workerPoolId !== frozenWorkerExecution.workerPoolId
    || !frozenWorkerExecution.resourcePolicy.allowedWorkerPoolIds.includes(resolvedExecutionTarget.workerPoolId)
  )) {
    throw validationError(
      "Selected Linux Worker Pool is not authorized by the Run ResourcePolicy",
      "worker_pool_not_allowed",
      "重新选择项目已授权的 Worker Pool 后重试",
    );
  }
  const executionSnapshot = resolvedExecutionTarget.type === "execution_gateway" ? {
    target: {
      type: "execution_gateway" as const,
      // Freeze the dispatch identity at trigger time so a later re-binding or
      // HA failover cannot silently re-point an already-created Run. The leader
      // is still resolved per activation from live gateway heartbeats.
      ...(gatewayRoute
        ? { companyId: gatewayRoute.companyId, haGroupId: gatewayRoute.haGroupId }
        : {}),
    },
    resolvedAt: occurredAt.toISOString(),
  } : {
    target: resolvedExecutionTarget,
    ...(resolvedExecutionTarget.type === "linux_worker_pool" && frozenWorkerExecution
      ? {
          workerExecution: frozenWorkerExecution,
          resourcePolicyVersion: projectResourcePolicyDigest(frozenWorkerExecution.resourcePolicy),
        }
      : {}),
    resolvedAt: occurredAt.toISOString(),
  };
  const grants = await dependencies.snapshotBindingGrants({ bindingId: snapshots.bindingSnapshot.id, now: occurredAt });
  const runGraphSnapshot = resolvePublishedRunGraphSnapshot({
    rootLoopVersionId: snapshots.bindingSnapshot.activeVersionId,
    versions: await dependencies.readPublishedVersions(task.projectId),
  });
  if (resolvedExecutionTarget.type !== "linux_worker_pool" && runGraphSnapshot.loopVersions.some(({ graph }) =>
    graph.nodes.some((node) => node.type === "platform_action" && node.executionTarget === "worker"))) {
    throw validationError("此 Loop 包含 Worker 同步节点，请选择 Linux Worker");
  }
  // TriggerReceipt uniqueness includes the binding, not the task. Namespace the
  // business event by Task so two Tasks can safely use the same client command.
  const triggerSourceEventId = taskLoopTriggerSourceEventId(input.taskId, input.commandId);
  const existing: TriggeredTaskLoop | null = await dependencies.readExistingTaskLoopRunByTaskCommand({
    projectId: task.projectId,
    taskId: task.id,
    sourceEventId: triggerSourceEventId,
  });
  if (existing) return existing;
  const identity = buildLoopTriggerIdentity({
    bindingId: snapshots.bindingSnapshot.id,
    triggerType: "task_event",
    sourceEventId: triggerSourceEventId,
  });
  await dependencies.cancelSupersededTaskRuns({
    taskId: task.id,
    excludeRunId: identity.runId,
    now: occurredAt,
    actor: { type: "user", id: input.actorUserId },
  });
  const usesBranchDevelopment = task.developmentTemplateKind === "branch-development"
    || (!task.developmentTemplateKind && task.developmentTemplateKey === "branch-development");
  const branchAssignment = task.taskBranch
    ? { taskBranch: task.taskBranch }
    : usesBranchDevelopment
      ? await dependencies.assignTaskBranch({
        actor: { type: "user", id: input.actorUserId },
        commandId: taskBranchCommandId(input.commandId),
        correlationId: `task:${input.taskId}`,
        taskId: input.taskId,
        expectedVersion: task.version,
      })
      : { taskBranch: null };
  const inputSnapshot = {
    ...input.payload,
    commandId: input.commandId,
    taskId: task.id,
    projectId: task.projectId,
    taskNumber: task.taskNumber,
    shortId: task.shortId,
    taskBranch: branchAssignment.taskBranch,
    taskCreatedAt: task.createdAt.toISOString(),
    productionBranch: task.productionBranch,
    stagingBranch: task.stagingBranch,
  };
  const run = await dependencies.createGraphLoopRun({
    id: identity.runId,
    triggerReceiptId: identity.triggerReceiptId,
    bindingId: snapshots.bindingSnapshot.id,
    triggerType: "task_event",
    sourceEventId: triggerSourceEventId,
    commandId: input.commandId,
    projectId: task.projectId,
    supersedeTaskRuns: true,
    taskId: input.taskId,
    loopVersionId: snapshots.bindingSnapshot.activeVersionId,
    inputSnapshot,
    bindingSnapshot,
    executionSnapshot,
    policySnapshot: {
      ...snapshots.policySnapshot,
      autoAdoptRecommendation: input.autoAdoptRecommendation === true,
    },
    grantSnapshot: grantSnapshot(grants),
    runGraphSnapshot,
    budgetSnapshot: snapshots.budgetSnapshot,
    occurredAt,
    correlationId: `task:${input.taskId}`,
    actor: { type: "user", id: input.actorUserId },
  }) as TriggeredTaskLoop;
  await createBoundGatewayIntent({
    task: {
      id: task.id,
      projectId: task.projectId,
      shortId: task.shortId,
    },
    binding,
    bindingSnapshot,
    runGraphSnapshot,
    budgetSnapshot: snapshots.budgetSnapshot,
    loopRunId: run.id,
    now: occurredAt,
    dependencies,
  });
  return run;
}

/** Shared Task Loop entry point for Web, MCP and LiveSession. */
export async function startTaskLoop(input: {
  actorUserId: string;
  taskId: string;
  commandId: string;
  bindingId?: string;
  executionTarget: TaskLoopExecutionTarget;
  autoAdoptRecommendation?: boolean;
}, dependencies: TaskLoopTriggerCommandDependencies = taskLoopDependencies): Promise<TriggeredTaskLoop> {
  const start = () => triggerTaskLoop({
    actorUserId: input.actorUserId,
    taskId: input.taskId,
    commandId: input.commandId,
    executionTarget: input.executionTarget,
    payload: {},
    ...(input.autoAdoptRecommendation === undefined
      ? {}
      : { autoAdoptRecommendation: input.autoAdoptRecommendation }),
    ...(input.bindingId === undefined ? {} : { bindingId: input.bindingId }),
  }, dependencies);
  try {
    return await start();
  } catch (error) {
    if (!isBindingCreationConflict(error)) throw error;
    return start();
  }
}

async function readExistingTaskLoopRunByTaskCommand(input: {
  projectId: string;
  taskId: string;
  sourceEventId: string;
}): Promise<TriggeredTaskLoop | null> {
  const receipts = await prisma.triggerReceipt.findMany({
    where: {
      triggerType: "task_event",
      sourceEventId: input.sourceEventId,
      loopRun: { is: { projectId: input.projectId, taskId: input.taskId } },
    },
    select: { loopRun: { select: { id: true, engineKind: true } } },
    take: 2,
  });
  if (receipts.length > 1) throw validationError("Task Loop command resolved to multiple Runs");
  const run = receipts[0]?.loopRun;
  return run ? { id: run.id, engineKind: run.engineKind } : null;
}

const ACTIVE_TASK_LOOP_RUN_STATUSES = ["created", "pending", "running", "paused", "waiting", "waiting_approval"] as const;

async function cancelSupersededTaskRuns(input: {
  taskId: string;
  excludeRunId: string;
  now: Date;
  actor: OrchestrationActor;
}) {
  await prisma.$transaction(async (tx) => {
    const runs = await tx.loopRun.findMany({
      where: {
        taskId: input.taskId,
        id: { not: input.excludeRunId },
        status: { in: [...ACTIVE_TASK_LOOP_RUN_STATUSES] },
      },
      select: { id: true, projectId: true },
    });
    for (const run of runs) {
      const previous = await tx.loopRun.findUnique({
        where: { id: run.id },
        select: { status: true, version: true },
      });
      if (!previous || !(ACTIVE_TASK_LOOP_RUN_STATUSES as readonly string[]).includes(previous.status)) continue;
      const transitioned = await tx.loopRun.updateMany({
        where: { id: run.id, status: previous.status, version: previous.version },
        data: {
          status: "cancelled",
          finishedAt: input.now,
          stopReason: "superseded_by_restart",
          version: { increment: 1 },
        },
      });
      if (transitioned.count !== 1 || !run.projectId) continue;
      const nextVersion = previous.version + 1;
      await tx.orchestrationEvent.create({
        data: {
          id: derivedPersistenceId(["task-loop-superseded-event", run.id]),
          aggregateType: "run",
          aggregateId: run.id,
          aggregateVersion: nextVersion,
          sequence: nextVersion,
          eventType: "loop.run.cancelled",
          correlationId: `task:${input.taskId}`,
          commandId: `task-loop-superseded:${run.id}`,
          actorType: input.actor.type,
          actorId: input.actor.id,
          occurredAt: input.now,
          payload: { previousStatus: previous.status, reason: "superseded_by_restart", projectId: run.projectId },
        },
      });
      await invalidateLoopRunAgentLeases({ tx, loopRunId: run.id, reason: "cancel", now: input.now });
    }
  });
}

function isBindingCreationConflict(error: unknown): boolean {
  return error instanceof Error
    && error.message === "Loop binding changed before Run creation"
    && "code" in error
    && error.code === "validation_failed";
}

async function createBoundGatewayIntent(input: {
  task: GatewayIntentTask;
  binding: unknown;
  bindingSnapshot: ReturnType<typeof resolveLoopTriggerSnapshots>["bindingSnapshot"];
  runGraphSnapshot: ReturnType<typeof resolvePublishedRunGraphSnapshot>;
  budgetSnapshot: ReturnType<typeof resolveLoopTriggerSnapshots>["budgetSnapshot"];
  loopRunId: string;
  now: Date;
  dependencies: TaskLoopTriggerCommandDependencies;
}): Promise<void> {
  const projectId = input.task.projectId;
  if (!projectId) return;
  const route = await input.dependencies.resolveGatewayProjectRoute?.({ projectId }) ?? null;
  if (!route) return;
  const binding = bindingRecord(input.binding);
  const project = bindingRecord(binding.project);
  const environment = bindingRecord(project.environmentConfiguration);
  const taskSnapshot = {
    ...input.bindingSnapshot,
    ...(route.haGroupId ? { gatewayHaGroupId: route.haGroupId } : {}),
  };
  const createIntent = input.dependencies.createGatewayTaskIntent;
  if (!createIntent) {
    throw Object.assign(new Error("执行网关任务意图服务未配置"), { code: "gateway_intent_unavailable" });
  }
  const result = await createIntent({
    companyId: route.companyId,
    projectId,
    taskId: input.task.id,
    projectSlug: projectSlug(project, projectId),
    loopRunId: input.loopRunId,
    budgetVersion: 1,
    budgetLimitMicroUsd: budgetLimitMicroUsd(input.bindingSnapshot),
    modelRouteRef: modelRouteReference(input.bindingSnapshot),
    modelPolicy: modelPolicy(input.bindingSnapshot),
    workflowVersionRef: input.runGraphSnapshot.rootLoopVersionId,
    pluginVersionRefs: pluginVersionReferences(input.runGraphSnapshot),
    credentialRequirements: credentialRequirements(environment.entries),
    taskShortId: input.task.shortId,
    priority: 0,
    idempotencyKey: createHash("sha256")
      .update(["gateway-task-intent", input.task.id, input.loopRunId, String(taskSnapshot.version)].join("\0"))
      .digest("hex"),
    now: input.now,
  });
  if (result && typeof result === "object" && "code" in result) {
    throw Object.assign(new Error("执行网关任务意图生成失败"), { code: String(result.code) });
  }
}

function bindingRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function projectSlug(project: Record<string, unknown>, projectId: string): string {
  const name = typeof project.name === "string" ? project.name.trim().toLowerCase() : "";
  const normalized = name.replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 128);
  return normalized || projectId;
}

function modelRouteReference(binding: ReturnType<typeof resolveLoopTriggerSnapshots>["bindingSnapshot"]): string {
  const stage = Object.values(binding.workerExecution?.workerStageConfigurations ?? {})
    .find((value) => value && typeof value === "object" && typeof Reflect.get(value, "model") === "string");
  const model = stage && typeof stage === "object" && typeof Reflect.get(stage, "model") === "string"
    ? String(Reflect.get(stage, "model"))
    : "gateway-default";
  return model;
}

function budgetLimitMicroUsd(
  binding: ReturnType<typeof resolveLoopTriggerSnapshots>["bindingSnapshot"],
): number {
  return Math.round((binding.workerExecution?.resourcePolicy.limits.maxCostUsd ?? 0) * 1_000_000);
}

function modelPolicy(binding: ReturnType<typeof resolveLoopTriggerSnapshots>["bindingSnapshot"]) {
  const stages = Object.values(binding.workerExecution?.workerStageConfigurations ?? {});
  const stage = stages.find((value) => value && typeof value === "object" && typeof Reflect.get(value, "model") === "string");
  const record = bindingRecord(stage);
  return {
    provider: typeof record.provider === "string" ? record.provider : binding.allowedProviders[0] ?? "gateway-default",
    model: typeof record.model === "string" ? record.model : "gateway-default",
    ...(typeof record.reasoningEffort === "string" ? { reasoningEffort: record.reasoningEffort } : {}),
    fallback: "compatible_channel_only" as const,
  };
}

function pluginVersionReferences(snapshot: ReturnType<typeof resolvePublishedRunGraphSnapshot>): string[] {
  return [...new Set(snapshot.loopVersions.flatMap(({ graph }) => graph.nodes.flatMap((node) => (
    node.type === "extension_action"
      ? [node.packageVersion]
      : []
  ))))].sort();
}

function credentialRequirements(value: unknown): Array<{
  name: string;
  purpose: "database" | "git" | "license" | "mcp" | "other";
  version: number;
}> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const candidate = bindingRecord(entry);
    const purpose = candidate.purpose;
    const name = typeof candidate.name === "string" ? candidate.name.trim().toUpperCase() : "";
    const version = candidate.revision;
    const validPurpose = purpose === "database" || purpose === "git" || purpose === "license" || purpose === "mcp" || purpose === "other";
    return candidate.status === "configured"
      && /^[A-Z][A-Z0-9_]*$/u.test(name)
      && validPurpose
      && typeof version === "number"
      && Number.isInteger(version)
      && version > 0
      ? [{ name, purpose, version }]
      : [];
  });
}

function taskBranchCommandId(commandId: string): string {
  return createHash("md5").update(`task-branch\0${commandId}`).digest("hex");
}

function assertRequestedWorkerTarget(
  workerExecution: {
    workerPoolId: string;
    resourcePolicy: { allowedWorkerPoolIds: string[] };
  } | undefined,
  target: TaskLoopExecutionTarget | undefined,
) {
  if (target?.type !== "linux_worker_pool") return;
  if (!workerExecution) {
    throw validationError(
      "Selected Linux Worker Pool is not authorized by the Project ResourcePolicy",
      "worker_pool_not_allowed",
      "重新选择项目已授权的 Worker Pool 后重试",
    );
  }
  if (
    target.workerPoolId !== workerExecution.workerPoolId
    || !workerExecution.resourcePolicy.allowedWorkerPoolIds.includes(target.workerPoolId)
  ) {
    throw validationError(
      "Selected Linux Worker Pool is not authorized by the Project ResourcePolicy",
      "worker_pool_not_allowed",
      "重新选择项目已授权的 Worker Pool 后重试",
    );
  }
}

function taskLoopTriggerSourceEventId(taskId: string, commandId: string): string {
  return createHash("md5").update(["task-loop", taskId, commandId].join("\0")).digest("hex");
}

function grantSnapshot(grants: unknown[]): { automationGrantIds: string[]; grants: unknown[] } {
  const normalized = grants.map((grant) => {
    if (!grant || typeof grant !== "object" || Array.isArray(grant) || typeof Reflect.get(grant, "id") !== "string") {
      throw Object.assign(new Error("AutomationGrant snapshot is invalid"), { code: "validation_failed" });
    }
    return grant;
  });
  return {
    automationGrantIds: normalized.map((grant) => Reflect.get(grant, "id") as string),
    grants: normalized,
  };
}

function policyDenied(message: string): Error {
  return Object.assign(new Error(message), { code: "policy_denied" });
}

function validationError(message: string, reason?: string, repairAction?: string): Error {
  return Object.assign(new Error(message), {
    code: "validation_failed",
    ...(reason === undefined ? {} : { reason }),
    ...(repairAction === undefined ? {} : { repairAction }),
  });
}

function notFound(message: string): Error {
  return Object.assign(new Error(message), { code: "not_found" });
}
