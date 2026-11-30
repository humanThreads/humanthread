import { createHash } from "node:crypto";

import type { SmartTeamAttemptView } from "./smart-team-attempt-client";
import {
  buildSmartTeamWorkerAssignment,
  buildWorkerPayloadFromSmartTeamAssignment,
} from "./smart-team-worker-assignment";
import { buildMultiTurnTurns } from "./smart-team-lead-router";

/**
 * 网关侧的智能团队 → Worker 桥接。
 *
 * 平台只下发 attempt（attemptId + leaseGeneration）；这里负责：
 * 1. 用网关本地事实（模型路由、镜像）补全执行分配；
 * 2. 写进 Worker 可读取的执行分配存储；
 * 3. 为 Worker 签发会话并拉起 Worker Pod。
 *
 * 注意：本模块不代替 Worker 上报结果。结果仍由 Worker 通过 /worker/reports
 * 交给网关，再由网关回报平台，保证「一次回报只生效一次」。
 */
export interface SmartTeamWorkerBridgeDependencies {
  companyId: string;
  gatewayId: string;
  haGroupId: string;
  resolveModelRoute(input: { attempt: SmartTeamAttemptView }): Promise<{
    endpoint: string;
    model: string;
    provider: "codex" | "deepseek" | "claude";
    reasoningEffort: string;
    apiKeyReference: string;
    /** 真实模型站点与路由标识：Worker 取模型密钥时会校验这两项，不能用占位值。 */
    siteId: string;
    routeId?: string;
  } | null>;
  /**
   * 负责人路由：决定本轮由负责人自己答还是交给角色。
   * 未注入时退回尝试次数中的 leadRoute（若平台已给出）。
   */
  /**
   * 负责人规划：让模型输出角色分工计划，用于生成多轮执行。
   * 未注入或规划失败时退回单轮整合。
   */
  planTurns?(input: {
    attempt: SmartTeamAttemptView;
    objective: string;
    roles: readonly { key: string; name: string }[];
  }): Promise<readonly { roleKey: string; roleName: string; task: string }[]>;
  decideLeadRoute?(input: {
    attempt: SmartTeamAttemptView;
    message: string;
    roles: readonly { key: string; name: string; description?: string }[];
    mentionedRoleKeys?: readonly string[];
  }): Promise<{ kind: "lead" } | { kind: "roles"; roleKeys: string[] }>;
  reserveSlot(input: { attempt: SmartTeamAttemptView; taskShortId: string; projectSlug: string }): Promise<{
    slotId: string;
    taskPath: string;
    fencingEpoch: number;
  }>;
  /** 公司引用：仅用于派生日志目录摘要，不下发给 Worker 正文。 */
  companyRef?: string;
  registerExecutionAssignment(input: { taskId: string; slotId: string; assignment: Record<string, unknown> }): Promise<void>;
  issueWorkerSession(input: {
    taskId: string;
    attemptId: string;
    projectId: string;
    slotId: string;
  }): Promise<{ token: string; endpoint: string }>;
  startWorker(input: { taskId: string; fencingEpoch: number; gatewaySession: { token: string; endpoint: string } }): Promise<void>;
  now?: () => Date;
}

/**
 * Worker 工作目录短号必须匹配 `^[A-Z][A-Z0-9]{1,31}\d+$`：字母开头、字母数字、
 * 以数字结尾。平台短号（如 HT100049）可直接用；缺失时由 attemptId 派生一个
 * 稳定且合法的短号，避免工作目录校验失败。
 */
export function normalizeWorkerShortId(candidate: unknown, attemptId: string): string {
  if (typeof candidate === "string" && /^[A-Z][A-Z0-9]{1,31}\d+$/u.test(candidate.trim())) {
    return candidate.trim();
  }
  const hex = createHash("md5").update(`smart-team-short-id\0${attemptId}`).digest("hex");
  const digits = String(parseInt(hex.slice(0, 6), 16)).padStart(3, "0");
  return `ST${digits}`;
}

export function smartTeamAttemptTaskId(attemptId: string): string {
  return `smart-team-attempt:${attemptId}`;
}

/** 平台真实项目 ID：模型中继与凭据解析都按它校验。 */
function resolvePlatformProjectId(attempt: SmartTeamAttemptView): string {
  const context = (attempt.workerExecutionContext ?? {}) as { project?: { id?: unknown } | null; projectId?: unknown };
  if (typeof context.projectId === "string" && context.projectId.trim()) return context.projectId.trim();
  if (typeof context.project?.id === "string" && context.project.id.trim()) return context.project.id.trim();
  return `smart-team:${attempt.requestId}`;
}

export function smartTeamAgentRunId(attemptId: string, leaseGeneration: number): string {
  return `smart-team-run:${attemptId}:${leaseGeneration}`;
}

export function smartTeamWorkerPoolId(companyId: string, gatewayId: string): string {
  return createHash("md5").update(`gateway-worker-pool\0${companyId}\0${gatewayId}`).digest("hex");
}

/** 已派发过的 attempt：重复派发会撤销 Worker 正在使用的会话，必须幂等。 */
const dispatched = new Map<string, { slotId: string; taskId: string }>();

export function resetSmartTeamWorkerDispatchState(): void {
  dispatched.clear();
}

export async function dispatchSmartTeamAttemptToWorker(
  input: { attempt: SmartTeamAttemptView },
  dependencies: SmartTeamWorkerBridgeDependencies,
): Promise<{ slotId: string; taskId: string }> {
  const dispatchKey = `${input.attempt.attemptId}:${input.attempt.leaseGeneration}`;
  const existing = dispatched.get(dispatchKey);
  if (existing) return existing;
  const attempt = input.attempt;
  const context = (attempt.workerExecutionContext ?? {}) as {
    taskShortId?: unknown;
    project?: { productionBranch?: unknown } | null;
  } | null;
  const taskShortId = normalizeWorkerShortId(context?.taskShortId, attempt.attemptId);
  const projectSlug = `smart-team-${attempt.attemptId.slice(0, 12)}`;
  const route = await dependencies.resolveModelRoute({ attempt });
  if (!route) throw Object.assign(new Error("smart_team_model_route_unavailable"), { code: "smart_team_model_route_unavailable" });

  // 负责人路由决策：团队配了负责人时，派发前判断本轮由谁承接。
  const routeContext = (attempt.workerExecutionContext ?? {}) as {
    leadAgentId?: unknown;
    leadRoute?: unknown;
    roleCatalog?: unknown;
    objective?: unknown;
  } | null;
  const hasLead = typeof routeContext?.leadAgentId === "string" && routeContext.leadAgentId.length > 0;
  const roleCatalog = Array.isArray(routeContext?.roleCatalog)
    ? routeContext.roleCatalog.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const entry = item as { key?: unknown; name?: unknown; kind?: unknown };
        if (typeof entry.key !== "string" || entry.kind !== "agent") return [];
        return [{ key: entry.key, name: String(entry.name ?? entry.key) }];
      })
    : [];
  const explicitRoute = routeContext?.leadRoute as { kind?: unknown; roleKeys?: unknown } | undefined;
  let leadRoute = explicitRoute?.kind === "roles" && Array.isArray(explicitRoute.roleKeys)
    ? { kind: "roles" as const, roleKeys: explicitRoute.roleKeys.filter((key): key is string => typeof key === "string") }
    : explicitRoute?.kind === "lead"
      ? { kind: "lead" as const }
      : undefined;
  // 平台没给路由且团队有负责人时，由网关用一次模型调用做决策。
  if (!leadRoute && hasLead && roleCatalog.length > 0 && dependencies.decideLeadRoute) {
    const message = typeof routeContext?.objective === "string" ? routeContext.objective : attempt.objective;
    leadRoute = await dependencies.decideLeadRoute({ attempt, message, roles: roleCatalog }).catch(() => ({ kind: "lead" as const }));
  }
  // 负责人规划：按角色分工生成多轮计划；失败则不启用多轮。
  let plannedTurns: ReturnType<typeof buildMultiTurnTurns> = [];
  // 可观测：为什么没有进入多轮。缺任一条件都退回单轮。
  if (!hasLead || roleCatalog.length === 0 || !dependencies.planTurns || leadRoute?.kind !== "lead") {
    console.warn(JSON.stringify({
      event: "smart_team.multi_turn_skipped",
      hasLead, roleCatalogSize: roleCatalog.length,
      hasPlanTurns: Boolean(dependencies.planTurns),
      routeKind: leadRoute?.kind ?? null,
    }));
  }
  if (hasLead && roleCatalog.length > 0 && dependencies.planTurns && leadRoute?.kind === "lead") {
    const message = typeof routeContext?.objective === "string" ? routeContext.objective : attempt.objective;
    const steps = await dependencies.planTurns({ attempt, objective: message, roles: roleCatalog })
      .catch(() => [] as readonly { roleKey: string; roleName: string; task: string }[]);
    if (steps.length > 0) plannedTurns = buildMultiTurnTurns({ objective: message, planSteps: steps });
  }
  const lease = await dependencies.reserveSlot({ attempt, taskShortId, projectSlug });
  const taskId = smartTeamAttemptTaskId(attempt.attemptId);
  const assignment = buildSmartTeamWorkerAssignment({
    attempt: leadRoute
      ? {
          ...attempt,
          workerExecutionContext: {
            ...(attempt.workerExecutionContext as object ?? {}),
            leadRoute,
          },
        }
      : attempt,
    // 多轮计划是 assignment 顶层字段（Worker 从 smartTeamAttempt.turns 读取），
    // 放进 workerExecutionContext 不会被构建器读到。
    ...(plannedTurns.length > 0 ? { turns: plannedTurns } : {}),
    leaseGeneration: lease.fencingEpoch,
    taskPath: lease.taskPath,
    haGroupId: dependencies.haGroupId,
    workerSessionId: `smart-team:${attempt.attemptId}`,
    slotId: lease.slotId,
    modelEndpoint: route.endpoint,
    modelId: route.model,
    modelApiKeyReference: route.apiKeyReference,
    modelProvider: route.provider,
    reasoningEffort: route.reasoningEffort,
  });
  const baseBranch = typeof context?.project?.productionBranch === "string" && context.project.productionBranch.trim()
    ? context.project.productionBranch.trim()
    : "main";
  void baseBranch;
  const executionSnapshot = {
    version: 1,
    workerPoolId: smartTeamWorkerPoolId(dependencies.companyId, dependencies.gatewayId),
    resourcePolicyVersion: `sha256:${createHash("sha256").update(JSON.stringify({
      companyId: dependencies.companyId,
      haGroupId: dependencies.haGroupId,
      attemptId: attempt.attemptId,
      leaseGeneration: attempt.leaseGeneration,
    })).digest("hex")}`,
    // 智能团队工序不读写代码仓库：不写 repository，避免 Worker 强制 clone。
    // baseBranch 仅作为快照上下文保留，供审计与后续扩展。
    model: {
      provider: route.provider,
      siteId: route.siteId,
      ...(route.routeId ? { routeId: route.routeId } : {}),
      endpoint: route.endpoint,
      apiKeyReference: route.apiKeyReference,
      model: route.model,
      reasoningEffort: route.reasoningEffort,
    },
    resources: { gpu: false, unityBuild: false },
    deliveryPolicy: { requireGitDelivery: false },
    grants: [],
    logPolicy: { redactCredentials: true },
  };
  const platformProjectId = resolvePlatformProjectId(attempt);
  const payload = buildWorkerPayloadFromSmartTeamAssignment({
    assignment,
    agentRunId: smartTeamAgentRunId(attempt.attemptId, lease.fencingEpoch),
    taskPath: lease.taskPath,
    executionSnapshot,
    // 日志目录需要真实任务号与公司引用；缺失时 Worker 侧不落盘而不是猜路径。
    ...(taskShortId ? { taskShortId } : {}),
    ...(dependencies.companyRef ? { companyRef: dependencies.companyRef } : {}),
  });
  if (platformProjectId) payload.projectId = platformProjectId;
  // 存储记录与 Worker 载荷必须使用同一个 worker 侧 taskId：claim 端会把载荷
  // 里的 taskId 与 Worker 会话绑定的 taskId 逐字比对，任何前缀差异都会被判
  // gateway_execution_assignment_invalid。
  const storedPayload = { ...payload, taskId, slotId: lease.slotId };
  await dependencies.registerExecutionAssignment({
    taskId,
    slotId: lease.slotId,
    assignment: storedPayload,
  });
  const session = await dependencies.issueWorkerSession({
    taskId,
    attemptId: attempt.attemptId,
    // 模型中继按真实平台项目反查绑定与站点凭据，不能用智能团队占位 ID。
    projectId: resolvePlatformProjectId(attempt),
    slotId: lease.slotId,
  });
  await dependencies.startWorker({
    taskId,
    fencingEpoch: lease.fencingEpoch,
    gatewaySession: session,
  });
  const result = { slotId: lease.slotId, taskId };
  dispatched.set(dispatchKey, result);
  return result;
}
