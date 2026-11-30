import { z } from "zod";
import {
  claimCollaborationAttemptRecord,
  cancelCollaborationRequestRecord,
  prisma,
  gatewayProjectDigest,
  readCollaborationRequestScope,
  recordCollaborationResultRecord,
  renewCollaborationAttemptLeaseRecord,
} from "@humanthread/db";
import { platformGatewayCompanyDigest } from "./platform-auth";
import { reconcileSmartTeamAttemptReport } from "@/lib/tasks/smart-team-task-attempt";

const reference = z.string().trim().min(1).max(191);
const digest = z.string().regex(/^[a-f0-9]{32}$/u);
const command = z.object({
  companyId: reference,
  action: z.enum(["list", "claim", "renew", "report", "revoke"]),
  requestId: digest.optional(),
  attemptId: digest.optional(),
  commandId: reference.optional(),
  workerId: reference.optional(),
  expectedLeaseGeneration: z.number().int().positive().optional(),
  leaseGeneration: z.number().int().positive().optional(),
  leaseDurationMs: z.number().int().min(1_000).max(86_400_000).optional(),
  capabilityVersionId: digest.optional(),
  authorizedCapabilityVersionId: digest.optional(),
  capabilityVersionDigest: digest.optional(),
  authorizedCapabilityVersionDigest: digest.optional(),
  artifactVersion: reference.optional(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  status: z.enum(["succeeded", "failed"]).optional(),
  budgetSpentMicroUsd: z.number().int().nonnegative().optional(),
  // 模型真实输出：写回会话用，不能丢。
  outputText: z.string().max(200_000).optional(),
  // 多轮执行的分轮产出：按轮次分别写回会话，发言人各不相同。
  turns: z.array(z.object({
    id: z.string().max(96),
    kind: z.enum(["lead_plan", "role", "lead_summary"]),
    success: z.boolean(),
    output: z.string().max(200_000),
    roleKey: z.string().max(96).optional(),
    roleName: z.string().max(191).optional(),
    speaker: z.object({
      kind: z.enum(["smart_team", "smart_team_lead", "smart_team_role"]),
      name: z.string().max(191).optional(),
    }).strict(),
    failureReason: z.string().max(1_000).optional(),
  }).strict()).max(16).optional(),
  reason: z.string().trim().min(1).max(2_000).optional(),
  limit: z.number().int().positive().max(100).optional(),
}).strict();

export type SmartTeamAttemptCommand = z.infer<typeof command>;

export type SmartTeamAttemptGatewayErrorCode =
  | "smart_team_attempt_invalid"
  | "smart_team_project_unbound"
  | "smart_team_attempt_not_found"
  | "smart_team_lease_owner_mismatch";

export class SmartTeamAttemptGatewayError extends Error {
  readonly code: SmartTeamAttemptGatewayErrorCode;
  constructor(code: SmartTeamAttemptGatewayErrorCode, message: string) { super(`${code}: ${message}`); this.name = "SmartTeamAttemptGatewayError"; this.code = code; }
}

export interface SmartTeamAttemptGatewayDependencies {
  scope(requestId: string): Promise<{ projectDigest: string; projectRef: string | null; status: string } | null>;
  bound(input: { companyDigest: string; haGroupId: string; projectDigest: string }): Promise<boolean>;
  claim(input: Parameters<typeof claimCollaborationAttemptRecord>[0]): Promise<Awaited<ReturnType<typeof claimCollaborationAttemptRecord>>>;
  renew(input: Parameters<typeof renewCollaborationAttemptLeaseRecord>[0]): Promise<Awaited<ReturnType<typeof renewCollaborationAttemptLeaseRecord>>>;
  report(input: Parameters<typeof recordCollaborationResultRecord>[0] & {
    /** 模型真实输出：不进协作合同，只用于写回会话。 */
    outputText?: string;
    /** 多轮执行的分轮产出。 */
    turns?: unknown[];
  }): Promise<Awaited<ReturnType<typeof recordCollaborationResultRecord>>>;
  revoke(input: Parameters<typeof cancelCollaborationRequestRecord>[0]): Promise<Awaited<ReturnType<typeof cancelCollaborationRequestRecord>>>;
  list(input: { companyDigest: string; haGroupId: string; limit: number }): Promise<unknown[]>;
}

const defaults: SmartTeamAttemptGatewayDependencies = {
  scope: (requestId) => readCollaborationRequestScope(requestId),
  bound: async ({ companyDigest, haGroupId, projectDigest }) => Boolean(await prisma.gatewayProjectBinding.findFirst({
    where: { companyDigest, haGroupId, projectDigest, status: "active" }, select: { id: true },
  })),
  claim: (input) => claimCollaborationAttemptRecord(input),
  renew: (input) => renewCollaborationAttemptLeaseRecord(input),
  report: async (input) => {
    const { outputText, turns, ...contract } = input;
    const result = await recordCollaborationResultRecord(contract);
    await reconcileSmartTeamAttemptReport({
      requestId: input.requestId,
      attemptId: input.attemptId,
      ...(outputText === undefined ? {} : { outputText }),
      ...(turns === undefined ? {} : { turns }),
    }).catch(() => undefined);
    return result;
  },
  revoke: (input) => cancelCollaborationRequestRecord(input),
  list: async ({ companyDigest, haGroupId, limit }) => {
    const bindings = await prisma.gatewayProjectBinding.findMany({
      where: { companyDigest, haGroupId, status: "active" },
      select: { projectDigest: true },
    });
    const projectDigests = new Set(bindings.map((binding) => binding.projectDigest));
    if (projectDigests.size === 0) return [];
    const rows = await prisma.collaborationAttemptRecord.findMany({
      where: { status: "active" },
      include: { request: true },
      orderBy: { updatedAt: "asc" },
      take: Math.min(limit * 4, 400),
    });
    const selected = rows.filter((row) => row.request.projectRef
      ? projectDigests.has(gatewayProjectDigest(row.request.projectRef))
      : false).slice(0, limit);
    return Promise.all(selected.map(async (row) => ({
      attemptId: row.id,
      requestId: row.requestId,
      attemptNo: row.attemptNo,
      leaseGeneration: row.leaseGeneration,
      capabilityVersionId: row.capabilityVersionDigest,
      executionTarget: row.executionTarget,
      objective: typeof row.request.questionSnapshot === "object" && row.request.questionSnapshot && "objective" in row.request.questionSnapshot
        ? String((row.request.questionSnapshot as { objective?: unknown }).objective ?? "")
        : "",
      expectedArtifact: row.request.expectedArtifact,
      modelPolicy: row.inputSnapshot && typeof row.inputSnapshot === "object" && "modelPolicy" in row.inputSnapshot
        ? (row.inputSnapshot as { modelPolicy?: unknown }).modelPolicy
        : null,
      capabilityId: typeof (row.request.questionSnapshot as { capabilityId?: unknown } | null)?.capabilityId === "string"
        ? String((row.request.questionSnapshot as { capabilityId?: unknown }).capabilityId)
        : null,
      /** Worker 执行所需的完整任务上下文，由平台在 list 时一次下发。 */
      workerExecutionContext: await buildWorkerExecutionContext(row),
    })));
  },
};

/**
 * Worker 需要真实任务上下文才能执行，而不是只有一句 objective。
 * 这里复用平台已有的任务/项目读取，避免网关再拼装一份副本。
 */
export async function buildWorkerExecutionContext(row: {
  request: { projectRef: string | null; questionSnapshot: unknown };
  id: string;
  attemptNo: number;
}): Promise<unknown | null> {
  const projectId = row.request.projectRef;
  if (!projectId) return null;
  const snapshot = row.request.questionSnapshot as {
    taskId?: unknown;
    roleModelPriorities?: unknown;
    /** 派发时的任务会话房间，用于把会话附件下发给智能员工。 */
    roomId?: unknown;
    /** 团队负责人（主会话）与结构化角色清单，供网关做路由判断。 */
    leadAgentId?: unknown;
    leadRoute?: unknown;
    roleCatalog?: unknown;
  } | null;
  const taskId = typeof snapshot?.taskId === "string" ? snapshot.taskId : null;
  if (!taskId) return null;
  // 任务会话里的附件：智能员工要能读到用户发送的图片与文件。
  const roomId = typeof snapshot?.roomId === "string" ? snapshot.roomId : null;
  // 会话里最近被 @ 的对象：智能团队执行时需要知道用户点名了什么。
  // 取最近若干条消息，在应用层过滤出带提及的记录，避免 JSON 空值查询差异。
  const recentMessages = roomId
    ? await prisma.chatMessageRecord.findMany({
        where: { roomId },
        select: { mentions: true, createdAt: true },
        orderBy: { createdAt: "desc" },
        take: 20,
      }).catch(() => [])
    : [];
  const mentioned: Record<"tasks" | "knowledge" | "agents", Map<string, { name: string; shortId?: string }>> = {
    tasks: new Map(), knowledge: new Map(), agents: new Map(),
  };
  for (const message of recentMessages) {
    const value = message.mentions as { tasks?: unknown; knowledge?: unknown; agents?: unknown } | null;
    if (!value) continue;
    for (const bucket of ["tasks", "knowledge", "agents"] as const) {
      const list = value[bucket];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const entry = item as { id?: unknown; name?: unknown; shortId?: unknown };
        if (typeof entry.id === "string" && typeof entry.name === "string") {
          mentioned[bucket].set(entry.id, {
            name: entry.name,
            ...(typeof entry.shortId === "string" && entry.shortId.trim() ? { shortId: entry.shortId.trim() } : {}),
          });
        }
      }
    }
  }
  const mentionPayload = {
    tasks: [...mentioned.tasks].map(([id, value]) => ({ id, ...value })),
    knowledge: [...mentioned.knowledge].map(([id, value]) => ({ id, ...value })),
    agents: [...mentioned.agents].map(([id, value]) => ({ id, ...value })),
  };
  const hasMentions = mentionPayload.tasks.length + mentionPayload.knowledge.length + mentionPayload.agents.length > 0;
  const roomAttachments = roomId
    ? await prisma.chatAttachment.findMany({
        where: { roomId, deletedAt: null },
        select: { id: true, originalName: true, mimeType: true, byteSize: true, storageKey: true },
        orderBy: { createdAt: "asc" },
        take: 20,
      }).catch(() => [])
    : [];
  // 随分配下发附件内容（base64），Worker 直接落盘给智能员工读，
  // 避免 Worker 再去平台鉴权下载。只下发文本类与图片，且限制总量。
  const inlinableMimes = new Set(["text/plain", "text/markdown", "text/csv", "application/json"]);
  const maxInlineBytes = 2 * 1024 * 1024;
  let inlineBudget = maxInlineBytes;
  const inlinedAttachments: Array<{ id: string; name: string; mimeType: string; contentBase64: string }> = [];
  const { readChatAttachment } = await import("../orchestration/chat-attachments");
  for (const item of roomAttachments) {
    if (Number(item.byteSize) > inlineBudget) continue;
    if (!inlinableMimes.has(item.mimeType)) continue;
    const loaded = await readChatAttachment({ attachmentId: item.id }).catch(() => null);
    if (!loaded) continue;
    inlineBudget -= loaded.content.byteLength;
    inlinedAttachments.push({
      id: item.id,
      name: item.originalName,
      mimeType: item.mimeType,
      contentBase64: Buffer.from(loaded.content).toString("base64"),
    });
  }
  const task = await prisma.task.findFirst({
    where: { id: taskId, projectId },
    select: {
      id: true, shortId: true, title: true, contentMarkdown: true, description: true,
      project: { select: { id: true, name: true, productionBranch: true, stagingBranch: true } },
    },
  });
  if (!task) return null;
  return {
    taskId: task.id,
    taskShortId: task.shortId,
    title: task.title,
    description: task.description ?? "",
    contentMarkdown: task.contentMarkdown ?? "",
    attemptNo: row.attemptNo,
    /** 平台真实项目 ID：网关模型中继与凭据解析按它校验。 */
    projectId: task.project?.id ?? task.id,
    project: task.project,
    /** 角色级模型优先级：网关按顺序取首个可用模型，不可用则回退下一个。 */
    roleModelPriorities: normalizeRoleModelPriorities(snapshot?.roleModelPriorities),
    // 负责人（主会话）与角色清单：网关据此判断本轮由谁承接。
    ...(typeof snapshot?.leadAgentId === "string" ? { leadAgentId: snapshot.leadAgentId } : {}),
    ...(snapshot?.leadRoute && typeof snapshot.leadRoute === "object"
      ? { leadRoute: snapshot.leadRoute as { kind?: unknown; roleKeys?: unknown } } : {}),
    ...(Array.isArray(snapshot?.roleCatalog) ? { roleCatalog: snapshot.roleCatalog } : {}),
    /** 任务会话房间：网关据此把会话里的附件下发给智能员工。 */
    ...(roomId ? { roomId } : {}),
    /** 会话里用户 @ 过的项目 / 知识库 / 智能员工，智能团队据此取上下文。 */
    ...(hasMentions ? { mentions: mentionPayload } : {}),
    /** 会话附件清单：Worker 下载后放到工作目录并告知 Codex。 */
    ...(roomAttachments.length > 0 ? {
      attachments: roomAttachments.map((item) => ({
        id: item.id, name: item.originalName, mimeType: item.mimeType, byteSize: Number(item.byteSize),
      })),
    } : {}),
    /** 可直接落盘的附件内容（base64），Worker 写到任务目录供智能员工读取。 */
    ...(inlinedAttachments.length > 0 ? { attachmentContents: inlinedAttachments } : {}),
  };
}

function normalizeRoleModelPriorities(value: unknown): Array<{ roleKey: string; modelRefs: string[] }> {
  if (!Array.isArray(value)) return [];
  const result: Array<{ roleKey: string; modelRefs: string[] }> = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as { roleKey?: unknown; modelRefs?: unknown };
    if (typeof candidate.roleKey !== "string" || !Array.isArray(candidate.modelRefs)) continue;
    const modelRefs = candidate.modelRefs.filter((ref): ref is string => typeof ref === "string" && ref.trim().length > 0);
    if (modelRefs.length > 0) result.push({ roleKey: candidate.roleKey, modelRefs });
  }
  return result;
}

function required<T>(value: T | undefined, field: string): T {
  if (value === undefined || value === null || value === "") throw new SmartTeamAttemptGatewayError("smart_team_attempt_invalid", `${field} 缺失`);
  return value;
}

async function requireBound(input: SmartTeamAttemptCommand, haGroupId: string, deps: SmartTeamAttemptGatewayDependencies) {
  const requestId = required(input.requestId, "requestId");
  const scope = await deps.scope(requestId);
  if (!scope) throw new SmartTeamAttemptGatewayError("smart_team_attempt_not_found", "协作请求不存在");
  const companyDigest = platformGatewayCompanyDigest(input.companyId);
  const gatewayProject = scope.projectRef ? gatewayProjectDigest(scope.projectRef) : scope.projectDigest;
  if (!await deps.bound({ companyDigest, haGroupId, projectDigest: gatewayProject })) {
    throw new SmartTeamAttemptGatewayError("smart_team_project_unbound", "项目未绑定到当前网关组");
  }
  return requestId;
}

export async function handleSmartTeamAttemptCommand(input: {
  gatewayId: string;
  haGroupId: string;
  companyId: string;
  command: unknown;
}, deps: SmartTeamAttemptGatewayDependencies = defaults): Promise<unknown> {
  const parsed = command.safeParse(input.command);
  if (!parsed.success) throw new SmartTeamAttemptGatewayError("smart_team_attempt_invalid", "网关尝试命令无效");
  const value = parsed.data;
  if (value.companyId !== input.companyId) throw new SmartTeamAttemptGatewayError("smart_team_attempt_invalid", "公司不匹配");
  if (value.action === "list") {
    return deps.list({ companyDigest: platformGatewayCompanyDigest(value.companyId), haGroupId: input.haGroupId, limit: value.limit ?? 20 });
  }
  const requestId = await requireBound(value, input.haGroupId, deps);
  const attemptId = required(value.attemptId, "attemptId");
  if (value.action === "claim") {
    const commandId = required(value.commandId, "commandId");
    return deps.claim({
      requestId, attemptId, commandId, workerId: required(value.workerId, "workerId"),
      expectedLeaseGeneration: required(value.expectedLeaseGeneration, "expectedLeaseGeneration"),
      leaseDurationMs: required(value.leaseDurationMs, "leaseDurationMs"),
    });
  }
  if (value.action === "renew") {
    const commandId = required(value.commandId, "commandId");
    return deps.renew({
      requestId, attemptId, commandId, workerId: required(value.workerId, "workerId"),
      expectedLeaseGeneration: required(value.expectedLeaseGeneration, "expectedLeaseGeneration"),
      leaseDurationMs: required(value.leaseDurationMs, "leaseDurationMs"),
    });
  }
  if (value.action === "revoke") {
    const commandId = required(value.commandId, "commandId");
    return deps.revoke({ requestId, commandId, reason: required(value.reason, "reason") });
  }
  required(value.workerId, "workerId");
  return deps.report({
    requestId, attemptId,
    leaseGeneration: required(value.leaseGeneration, "leaseGeneration"),
    ...(value.capabilityVersionDigest ? { capabilityVersionDigest: value.capabilityVersionDigest } : {}),
    ...(value.authorizedCapabilityVersionDigest ? { authorizedCapabilityVersionDigest: value.authorizedCapabilityVersionDigest } : {}),
    ...(value.capabilityVersionDigest ? {} : { capabilityVersionId: required(value.capabilityVersionId, "capabilityVersionId") }),
    ...(value.authorizedCapabilityVersionDigest ? {} : { authorizedCapabilityVersionId: required(value.authorizedCapabilityVersionId, "authorizedCapabilityVersionId") }),
    artifactVersion: required(value.artifactVersion, "artifactVersion"),
    fingerprint: required(value.fingerprint, "fingerprint"),
    ...(value.status ? { status: value.status } : {}),
    ...(value.budgetSpentMicroUsd === undefined ? {} : { budgetSpentMicroUsd: value.budgetSpentMicroUsd }),
    ...(value.outputText === undefined ? {} : { outputText: value.outputText }),
    ...(value.turns === undefined ? {} : { turns: value.turns }),
  });
}
