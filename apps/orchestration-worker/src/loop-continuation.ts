import { createHash } from "node:crypto";
import { createGraphLoopRun, createLoopNotificationIntent, prisma, type CreateGraphLoopRunInput } from "@humanthread/db";
import { buildLoopTriggerIdentity, planLoopContinuation } from "@humanthread/orchestration-core";

interface Dependencies {
  loadRun(id: string): Promise<unknown>;
  createRun(input: CreateGraphLoopRunInput): ReturnType<typeof createGraphLoopRun>;
  notifyStopped(input: { run: Record<string, unknown>; reason: string; now: Date }): Promise<unknown>;
  now(): Date;
}

const defaults: Dependencies = {
  loadRun: (id) => prisma.loopRun.findUnique({ where: { id }, include: { nodeRuns: true } }),
  createRun: (input) => createGraphLoopRun(input),
  now: () => new Date(),
  notifyStopped: async ({ run, reason, now }) => {
    const owner = record(run.bindingSnapshot)?.createdByUserId;
    if (typeof owner !== "string" || typeof run.projectId !== "string" || typeof run.id !== "string") return;
    await createLoopNotificationIntent({
      projectId: run.projectId, loopRunId: run.id, recipientUserId: owner,
      eventType: "loop.continuation.blocked", title: "后续运行已停止，需检查续跑条件",
      description: "当前运行的交付结果已保留。后续运行因进度未前移、配置变化、任务结束或新的人工运行而停止；请核对任务最新运行和续跑配置后再继续。",
      templateData: { reason }, occurredAt: now, dedupeKey: `continuation:${run.id}:${reason}`,
    });
  },
};

export async function handleLoopContinuationEvent(eventValue: unknown, dependencies: Dependencies = defaults): Promise<
  { status: "disabled" | "complete" } | { status: "blocked"; reason: string } | { status: "continued"; runId: string }
> {
  const event = record(eventValue);
  const payload = record(event?.payload);
  if (event?.eventType !== "loop.node.completed" || record(payload?.transition)?.status !== "completed"
    || typeof payload?.loopRunId !== "string") return { status: "disabled" };
  const run = record(await dependencies.loadRun(payload.loopRunId));
  if (!run) return { status: "disabled" };
  const plan = planLoopContinuation(run);
  if (plan.kind === "disabled" || plan.kind === "complete") return { status: plan.kind };
  const now = dependencies.now();
  const stop = async (reason: string) => {
    await dependencies.notifyStopped({ run, reason, now });
    return { status: "blocked" as const, reason };
  };
  if (plan.kind === "blocked") return stop(plan.reason);
  if (typeof run.taskId !== "string" || typeof run.projectId !== "string" || typeof run.bindingId !== "string"
    || typeof run.loopVersionId !== "string" || typeof run.id !== "string" || typeof run.version !== "number"
    || !record(run.executionSnapshot)) return stop("continuation_context_invalid");
  const sourceEventId = createHash("md5").update(JSON.stringify(["loop-continuation", run.id])).digest("hex");
  const identity = buildLoopTriggerIdentity({ bindingId: run.bindingId, triggerType: "task_event", sourceEventId });
  try {
    const next = await dependencies.createRun({
      id: identity.runId, triggerReceiptId: identity.triggerReceiptId,
      bindingId: run.bindingId, triggerType: "task_event", sourceEventId,
      taskId: run.taskId, projectId: run.projectId, loopVersionId: run.loopVersionId,
      inputSnapshot: { ...record(run.inputSnapshot), _loopContinuation: plan.marker },
      bindingSnapshot: run.bindingSnapshot, executionSnapshot: run.executionSnapshot,
      policySnapshot: run.policySnapshot, budgetSnapshot: run.budgetSnapshot,
      ...(run.grantSnapshot == null ? {} : { grantSnapshot: run.grantSnapshot }),
      ...(run.runGraphSnapshot == null ? {} : { runGraphSnapshot: run.runGraphSnapshot as NonNullable<CreateGraphLoopRunInput["runGraphSnapshot"]> }),
      continuationFence: { loopRunId: run.id, version: run.version, sourceNodeId: plan.sourceNodeId },
      occurredAt: now, correlationId: `task:${run.taskId}`, causationId: run.id,
      actor: { type: "system", id: "loop-continuation" },
    });
    return { status: "continued", runId: next.id };
  } catch (error) {
    const code = record(error)?.code;
    if (typeof code === "string" && (code.startsWith("loop_continuation_") || code === "validation_failed" || code === "loop_binding_unavailable")) return stop(code);
    throw error; // transient failures remain retryable by the durable Outbox
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
