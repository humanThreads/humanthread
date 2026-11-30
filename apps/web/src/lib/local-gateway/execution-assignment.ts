import {
  gatewayExecutionAssignmentSchema,
  projectResourcePolicyDigest,
  type GatewayExecutionAssignment,
} from "@humanthread/shared";
import type { GatewayExecutionAssignmentSource } from "@humanthread/db";
import { deriveTaskBranch } from "@humanthread/orchestration-core";

import { buildLinuxWorkerStagePrompt, withTaskExecutionContext } from "../orchestration/worker-commands";

/**
 * 把平台核验过的 assignment 事实组装成下发给执行网关的契约。
 *
 * 这里只使用冻结快照和既有表字段：不查询任何凭证值，不写入上游 Key，也不
 * 生成 Loop/Attempt 标识；`executionCredentials.apiKey` 恒为空串，凭证由
 * 网关在本地为一次 Attempt 签发临时模型 Key。
 */
export function buildGatewayExecutionAssignment(
  source: GatewayExecutionAssignmentSource,
): GatewayExecutionAssignment {
  const workerExecution = record(source.bindingSnapshot).workerExecution;
  const stage = record(record(workerExecution).workerStageConfigurations)[source.node.key];
  const taskBranch = source.task.taskBranch
    ?? deriveTaskBranch({ createdAt: source.task.createdAt, shortId: source.task.shortId });
  const requireGitDelivery = typeof record(stage).requireGitDelivery === "boolean"
    ? Boolean(record(stage).requireGitDelivery)
    : /(?:开发|实现|测试|build|code)/iu.test(source.node.label);
  const repositoryUrl = typeof record(workerExecution).workerRepositoryUrl === "string"
    ? String(record(workerExecution).workerRepositoryUrl).trim()
    : "";
  const allowedBranches = stringArray(record(record(workerExecution).workerBranchPolicy).allowedBranches);
  const resourcePolicy = record(workerExecution).resourcePolicy;
  const stageProvider = typeof record(stage).provider === "string" ? String(record(stage).provider) : null;
  const stageModel = typeof record(stage).model === "string" ? String(record(stage).model) : null;
  const stageReasoningEffort = typeof record(stage).reasoningEffort === "string"
    ? String(record(stage).reasoningEffort)
    : null;
  const taskContext = {
    id: source.task.id,
    projectId: source.projectId,
    taskNumber: source.task.taskNumber,
    shortId: source.task.shortId,
    taskBranch: source.task.taskBranch,
    createdAt: source.task.createdAt,
    project: source.task.project,
  };
  const prompt = buildLinuxWorkerStagePrompt({
    task: {
      id: source.task.id,
      projectId: source.projectId,
      taskNumber: source.task.taskNumber,
      shortId: source.task.shortId,
      title: source.task.title,
      description: source.task.description,
      contentMarkdown: source.task.contentMarkdown,
    },
    node: {
      key: source.node.key,
      label: source.node.label,
      promptTemplate: source.node.promptTemplate,
    },
    taskBranch,
    requireGitDelivery,
    inputSnapshot: withTaskExecutionContext(source.inputSnapshot, taskContext),
  });
  const resourcePolicyVersion = resourcePolicyVersionOf(resourcePolicy);
  const parsed = gatewayExecutionAssignmentSchema.safeParse({
    schemaVersion: 1,
    workerKind: "linux",
    taskId: source.taskId,
    projectId: source.projectId,
    projectSlug: source.projectSlug,
    taskShortId: source.taskShortId,
    agentRunId: source.agentRunId,
    loopRunId: source.loopRunId,
    loopNodeRunId: source.loopNodeRunId,
    loopNodeAttemptId: source.loopNodeAttemptId,
    attemptNo: source.attemptNo,
    leaseGeneration: source.leaseGeneration,
    acceptedThroughSequence: source.acceptedThroughSequence,
    prompt,
    credentialRequirements: source.credentialRequirements.map((requirement) => ({ ...requirement })),
    executionContext: {
      repository: repositoryUrl
        ? {
            url: repositoryUrl,
            branch: taskBranch,
            branchPolicy: { allowedBranches: allowedBranches.length > 0 ? allowedBranches : [taskBranch] },
          }
        : null,
      // A pinned intent is authoritative; a binding's legacy stage defaults
      // must not mutate its provider/model tuple or discard its site identity.
      modelPolicy: source.modelPolicy.siteId ? source.modelPolicy : {
        provider: stageProvider ?? source.modelPolicy.provider,
        model: stageModel ?? source.modelPolicy.model,
        ...(stageReasoningEffort ?? source.modelPolicy.reasoningEffort
          ? { reasoningEffort: stageReasoningEffort ?? source.modelPolicy.reasoningEffort }
          : {}),
        fallback: "compatible_channel_only" as const,
      },
      resources: {
        gpu: source.node.requiredCapabilities.includes("gpu"),
        unityBuild: source.node.requiredCapabilities.includes("unity")
          || source.node.requiredCapabilities.includes("unity_build"),
      },
      deliveryPolicy: { requireGitDelivery },
      grants: readGrantSnapshots(source.grantSnapshot),
      ...(resourcePolicyVersion === undefined ? {} : { resourcePolicyVersion }),
    },
    executionCredentials: { apiKey: "" },
  });
  if (!parsed.success) {
    throw Object.assign(new Error("Gateway execution assignment is invalid"), {
      code: "gateway_execution_assignment_invalid",
    });
  }
  return parsed.data;
}

function resourcePolicyVersionOf(value: unknown): `sha256:${string}` | undefined {
  if (value === null || value === undefined) return undefined;
  try {
    return projectResourcePolicyDigest(value);
  } catch {
    return undefined;
  }
}

function readGrantSnapshots(value: unknown): unknown[] {
  const grants = record(value).grants;
  return Array.isArray(grants) ? grants : [];
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "") : [];
}
