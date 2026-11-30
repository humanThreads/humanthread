import type { SmartTeamAttemptView } from "./smart-team-attempt-client";
import type { SmartTeamExecutionAssignment } from "./smart-team-assignment";

/**
 * 把平台下发的智能团队 attempt 转换成 Worker 可执行的 LinuxWorkerAssignment。
 *
 * 关键点：Worker 的执行合同历史上以 Loop 身份为主键，而智能团队 attempt 用
 * attemptId + leaseGeneration。这里不再伪造 Loop 身份，而是用 attempt 身份填满
 * Worker 需要读取的字段，并在执行提示里明确这是智能团队工序，避免 Worker 去
 * 索取不存在的 Loop 节点。
 */
export interface SmartTeamWorkerAssignmentInput {
  attempt: SmartTeamAttemptView;
  /** 网关槽位租约代次：执行分配的 leaseGeneration 必须与 Worker 会话 fencingEpoch 一致。 */
  leaseGeneration?: number;
  taskPath: string;
  haGroupId: string;
  workerSessionId: string;
  slotId: string;
  modelEndpoint: string;
  modelId: string;
  modelApiKeyReference: string;
  modelProvider: "codex" | "deepseek" | "claude";
  reasoningEffort: string;
}

const ZERO_DIGEST = "0".repeat(64);

/** 提及行：类型 + 名称，便于模型理解点名对象。 */
function mentionLabel(kind: string, name: string): string {
  return `${kind}：${name}`;
}

function text(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

function resourcePolicyVersion(): string {
  return `sha256:${ZERO_DIGEST}`;
}

export function buildSmartTeamWorkerAssignment(
  input: SmartTeamWorkerAssignmentInput & {
    /** 多轮执行计划：负责人规划后由网关生成。 */
    turns?: SmartTeamExecutionAssignment["turns"];
  },
): SmartTeamExecutionAssignment {
  const context = (input.attempt.workerExecutionContext ?? {}) as {
    taskShortId?: unknown;
    title?: unknown;
    description?: unknown;
    contentMarkdown?: unknown;
    project?: { productionBranch?: unknown; stagingBranch?: unknown } | null;
  } | null;
  const taskShortId = text(context?.taskShortId, "ST000");
  const title = text(context?.title, input.attempt.objective.slice(0, 120));
  const description = text(context?.description, "");
  const contentMarkdown = text(context?.contentMarkdown, "");
  const baseBranch = text(
    typeof context?.project?.productionBranch === "string" ? context.project.productionBranch : null,
    "main",
  );
  const taskBranch = `smart-team/${input.attempt.attemptId}`;
  // 会话附件：用户发在会话里的图片与文件，智能员工需要能读到。
  const rawAttachments = (context as { attachments?: unknown } | null)?.attachments;
  const attachments = Array.isArray(rawAttachments)
    ? rawAttachments.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const entry = item as { id?: unknown; name?: unknown; mimeType?: unknown; byteSize?: unknown };
        if (typeof entry.id !== "string" || typeof entry.name !== "string") return [];
        return [{ id: entry.id, name: entry.name, mimeType: String(entry.mimeType ?? ""), bytes: Number(entry.byteSize ?? 0) }];
      })
    : [];
  // 角色清单：负责人需要知道团队里有哪些角色可选，才能判断由谁承接。
  const rawCatalog = (context as { roleCatalog?: unknown } | null)?.roleCatalog;
  const roleCatalog = Array.isArray(rawCatalog)
    ? rawCatalog.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const entry = item as { key?: unknown; name?: unknown; kind?: unknown };
        if (typeof entry.key !== "string") return [];
        return [{ key: entry.key, name: String(entry.name ?? entry.key), kind: String(entry.kind ?? "agent") }];
      })
    : [];
  const agentRoles = roleCatalog.filter((role) => role.kind === "agent");
  const roleListLines = roleCatalog.map((role) => `- ${role.name}（${role.key}，${role.kind === "human" ? "人类成员" : "智能体"}）`);
  // 负责人路由：lead 表示主会话自己答，roles 表示交给指定角色。
  const rawRoute = (context as { leadRoute?: unknown } | null)?.leadRoute;
  const leadRoute = rawRoute && typeof rawRoute === "object"
    ? (rawRoute as { kind?: unknown; roleKeys?: unknown })
    : null;
  const routeKind = leadRoute?.kind === "roles" ? "roles" : leadRoute?.kind === "lead" ? "lead" : null;
  const routeRoleKeys = Array.isArray(leadRoute?.roleKeys)
    ? leadRoute!.roleKeys.filter((key): key is string => typeof key === "string")
    : [];
  // 用户 @ 过的对象：智能团队需要知道点名了哪个项目 / 知识库 / 智能员工。
  const rawMentions = (context as { mentions?: unknown } | null)?.mentions;
  const mentionBuckets = ["tasks", "knowledge", "agents"] as const;
  const mentionLabels: Record<(typeof mentionBuckets)[number], string> = {
    tasks: "任务", knowledge: "知识库", agents: "智能员工",
  };
  const mentionLines: string[] = [];
  if (rawMentions && typeof rawMentions === "object") {
    for (const bucket of mentionBuckets) {
      const list = (rawMentions as Record<string, unknown>)[bucket];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const entry = item as { name?: unknown; shortId?: unknown };
        if (typeof entry.name === "string" && entry.name.trim()) {
          // 任务带上 shortId，模型可据此定位具体任务。
          const shortId = typeof entry.shortId === "string" && entry.shortId.trim() ? `${entry.shortId.trim()} ` : "";
          mentionLines.push(`- ${mentionLabels[bucket]}：${shortId}${entry.name.trim()}`);
        }
      }
    }
  }
  // 附件内容随分配下发，Worker 落盘后智能员工可直接读文件。
  const rawContents = (context as { attachmentContents?: unknown } | null)?.attachmentContents;
  const attachmentContents = Array.isArray(rawContents)
    ? rawContents.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const entry = item as { id?: unknown; name?: unknown; mimeType?: unknown; contentBase64?: unknown };
        if (typeof entry.name !== "string" || typeof entry.contentBase64 !== "string") return [];
        return [{ name: entry.name, mimeType: String(entry.mimeType ?? ""), contentBase64: entry.contentBase64 }];
      })
    : [];
  const attachmentLines = attachments.map((item) => (
    `- ${item.name}（${item.mimeType || "未知类型"}，${item.bytes} 字节）\n  下载地址：/api/chat-attachments/${item.id}`
  ));
  const prompt = [
    `# 智能团队执行任务：${title}`,
    "",
    input.attempt.objective,
    "",
    description ? `## 任务描述\n${description}` : "",
    contentMarkdown ? `## 任务正文\n${contentMarkdown}` : "",
    mentionLines.length > 0 ? `## 用户提及\n${mentionLines.join("\n")}` : "",
    attachmentLines.length > 0 ? `## 会话附件\n${attachmentLines.join("\n")}` : "",
    "",
    roleListLines.length > 0 ? `## 团队角色\n${roleListLines.join("\n")}` : "",
    routeKind === "lead"
      ? [
          "## 本轮承接：团队负责人（主会话）",
          "你是这个团队的负责人，本轮由你直接对用户负责。",
          "",
          "### 判断与执行",
          "1. 如果这个问题不需要特定角色（例如询问任务本身、要求说明、闲聊、决策建议），你自己直接给出完整答案。",
          "2. 如果一份安排涉及多个角色，按角色分别给出该角色视角下的具体产出要点，最后由你整合成一份完整回答。",
          `3. 可用的智能体角色：${agentRoles.map((role) => role.name).join("、") || "（无）"}。`,
          "",
          "### 硬性要求",
          "- 直接给出有实质内容的回答，不要只写“已提交”“等待汇总”这类空话。",
          "- 不要以单个角色的口吻汇报，也不要声称在等别人汇总。",
          "- 人类成员负责审批与兜底，不要替他们做审批结论。",
        ].join("\n")
      : routeKind === "roles"
        ? `## 本轮承接\n本轮由这些角色承接：${routeRoleKeys.join("、")}。只输出这些角色的工作结果，不要输出其他角色的内容。`
        : "",
    "## 执行要求",
    "- 这是智能团队工序，不是旧 Loop 节点；不要索取 LoopRun/LoopNodeRun。",
    "- 完成后把结果写入工作目录，并按 Worker 合同回报结构化结果。",
    `- attemptId: ${input.attempt.attemptId}`,
    `- attemptNo: ${input.attempt.attemptNo}`,
    `- leaseGeneration: ${input.attempt.leaseGeneration}`,
  ].filter((line) => line !== "").join("\n");
  const modelPolicy = (input.attempt.modelPolicy ?? null) as { siteId?: unknown; routeId?: unknown } | null;
  return {
    schemaVersion: 1,
    attemptId: input.attempt.attemptId,
    requestId: input.attempt.requestId,
    // 多轮执行计划必须出现在 assignment 顶层，Worker 从这里读取。
    ...(input.turns ? { turns: input.turns } : {}),
    taskId: `smart-team:${input.attempt.attemptId}`,
    projectId: `smart-team:${input.attempt.requestId}`,
    projectSlug: `smart-team-${input.attempt.attemptId.slice(0, 12)}`,
    capabilityId: text(input.attempt.capabilityId, input.attempt.capabilityVersionId),
    capabilityVersionId: input.attempt.capabilityVersionId,
    attemptNo: input.attempt.attemptNo,
    leaseGeneration: input.leaseGeneration ?? input.attempt.leaseGeneration,
    objective: input.attempt.objective,
    prompt,
    ...(input.attempt.expectedArtifact && typeof input.attempt.expectedArtifact === "object"
      ? { expectedArtifact: input.attempt.expectedArtifact as Record<string, unknown> }
      : {}),
    modelPolicy: {
      provider: input.modelProvider,
      model: input.modelId,
      ...(typeof modelPolicy?.siteId === "string" ? { siteId: modelPolicy.siteId } : {}),
      reasoningEffort: input.reasoningEffort,
      fallback: "compatible_channel_only",
    },
    resources: { cpu: 1, memoryMb: 2048, diskMb: 4096, network: "allowlisted" },
    idempotencyKey: `smart-team:${input.attempt.attemptId}:${input.attempt.leaseGeneration}`,
    ...(attachmentContents.length > 0 ? { attachmentContents } : {}),
  };
}

/** Worker 侧 LinuxWorkerAssignment 兼容载荷：复用 attempt 身份，不伪造 Loop。 */
export function buildWorkerPayloadFromSmartTeamAssignment(input: {
  assignment: SmartTeamExecutionAssignment;
  agentRunId: string;
  taskPath: string;
  executionSnapshot: Record<string, unknown>;
  apiKey?: string;
  /**
   * Worker 侧日志落盘需要稳定的执行身份：任务 shortId、项目 slug 与公司摘要来源。
   * 这里显式下发，避免 Worker 从 prompt 或路径猜测。
   */
  taskShortId?: string;
  companyRef?: string;
}): Record<string, unknown> {
  return {
    workerKind: "linux",
    agentRunId: input.agentRunId,
    ...(input.taskShortId || input.companyRef
      ? {
          workerLogScope: {
            taskShortId: input.taskShortId ?? "",
            projectSlug: input.assignment.projectSlug,
            ...(input.companyRef ? { companyRef: input.companyRef } : {}),
          },
        }
      : {}),
    attemptId: input.assignment.attemptId,
    taskId: input.assignment.taskId,
    projectId: input.assignment.projectId,
    // Worker 合同要求这三个字段存在；用 attempt 身份填充，避免伪造 Loop 记录。
    loopRunId: input.assignment.attemptId,
    loopNodeRunId: input.assignment.attemptId,
    loopNodeAttemptId: input.assignment.attemptId,
    attemptNo: input.assignment.attemptNo,
    leaseGeneration: input.assignment.leaseGeneration,
    acceptedThroughSequence: 0,
    prompt: input.assignment.prompt,
    executionSnapshot: input.executionSnapshot,
    credentialRequirements: [],
    executionCredentials: { apiKey: input.apiKey ?? "" },
    ...(input.assignment.attachmentContents ? { attachmentContents: input.assignment.attachmentContents } : {}),
    smartTeamAttempt: {
      attemptId: input.assignment.attemptId,
      requestId: input.assignment.requestId,
      capabilityId: input.assignment.capabilityId,
      capabilityVersionId: input.assignment.capabilityVersionId,
      objective: input.assignment.objective,
      idempotencyKey: input.assignment.idempotencyKey,
      ...(input.assignment.turns ? { turns: input.assignment.turns } : {}),
    },
  };
}

export { resourcePolicyVersion };
