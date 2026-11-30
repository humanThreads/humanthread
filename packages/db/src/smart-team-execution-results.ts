import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { loopNodeResultSchema } from "@humanthread/shared";
import { reconcileSmartTeamWorkerAttempt, smartTeamWorkerAttemptKey, type SmartTeamRun, type SmartTeamRunLivePolicy, type SmartTeamWorkerBinding } from "@humanthread/orchestration-core";
import { fingerprintJsonValue } from "./loop-runtime";
import { OrchestrationPersistenceError } from "./orchestration-events";
import { prisma } from "./prisma";
import { smartTeamIdentityDigest } from "./smart-team-persistence";
import { executeTaskCommand, type TaskCommandDb, type TaskCommandTx } from "./tasks/command-repository";

/** Written by the system after activation/claim fixes one exact child attempt and lease. Never accepted from an HTTP callback. */
export interface SmartTeamExecutionReservation extends SmartTeamWorkerBinding {
  schemaVersion: 1;
  definitionId: string;
  parentTaskId: string;
  teamVersion: number;
  loopNodeAttemptId: string;
}
export const smartTeamExecutionActor = "smart-team-execution";
export const smartTeamExecutionBoundEvent = "smart_team.execution_bound";
export const smartTeamWorkerProofType = "smart_team_worker_proof";
export function smartTeamExecutionBindingId(loopRunId: string): string {
  return `st-execution-${createHash("sha256").update(JSON.stringify(["v1", loopRunId])).digest("hex")}`;
}
const record = (value: unknown): Record<string, unknown> | null => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const text = (value: unknown, length: number): value is string => typeof value === "string" && value.length > 0 && value.length <= length && value === value.trim();
function readReservation(value: unknown): SmartTeamExecutionReservation | null {
  const row = record(value);
  if (!row || row.schemaVersion !== 1 || !["parentRunId", "definitionId", "executorId"].every((key) => typeof row[key] === "string" && /^[a-f0-9]{32}$/.test(row[key] as string)) ||
    !["projectId", "parentTaskId", "childTaskId", "loopRunId", "loopVersionId", "loopNodeRunId", "agentRunId"].every((key) => text(row[key], 96)) || !text(row.loopNodeAttemptId, 128) ||
    !["stepKey", "loopNodeKey"].every((key) => typeof row[key] === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(row[key] as string)) ||
    !["round", "attempt", "teamVersion", "leaseGeneration", "childAttempt"].every((key) => positive(row[key])) ||
    !Array.isArray(row.expectedKeys) || !row.expectedKeys.length || row.expectedKeys.length > 8 ||
    !row.expectedKeys.every((key) => typeof key === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(key)) || new Set(row.expectedKeys).size !== row.expectedKeys.length) return null;
  if (row.childTaskId === row.parentTaskId) return null;
  return row as unknown as SmartTeamExecutionReservation;
}
export type SmartTeamExecutionResult = { handled: false; reason: string } | { handled: true; duplicate: boolean; revision: number };
interface Dependencies { db?: PrismaClient; livePolicy?: SmartTeamRunLivePolicy }

/** Only trusted stored facts enter this path. Unrelated Loop events are cheap no-ops. Parent state, task, proofs, activity and outbox share a transaction. */
export async function reconcilePersistedSmartTeamExecution(input: { loopRunId: string; now: Date }, dependencies: Dependencies = {}): Promise<SmartTeamExecutionResult> {
  if (!text(input.loopRunId, 96) || !Number.isFinite(input.now.getTime())) throw new Error("Invalid smart-team execution notification");
  const db = dependencies.db ?? prisma;
  return db.$transaction(async (tx): Promise<SmartTeamExecutionResult> => {
    const ignore = (reason: string): SmartTeamExecutionResult => ({ handled: false, reason });
    const id = smartTeamExecutionBindingId(input.loopRunId);
    const event = await tx.orchestrationEvent.findUnique({ where: { id } });
    if (!event || event.id !== id || event.eventType !== smartTeamExecutionBoundEvent || event.actorType !== "system" ||
      event.actorId !== smartTeamExecutionActor || event.aggregateType !== "task") return ignore("binding_not_found");
    const binding = readReservation(event.payload);
    if (!binding || binding.loopRunId !== input.loopRunId || event.aggregateId !== binding.parentTaskId) return ignore("invalid_binding");
    const attempt = await tx.loopNodeAttempt.findUnique({ where: { id: binding.loopNodeAttemptId }, include: { agentRun: true,
      loopNodeRun: { include: { loopRun: { include: { task: true } } } } } });
    const agent = attempt?.agentRun;
    const node = attempt?.loopNodeRun;
    const loop = node?.loopRun;
    const child = loop?.task;
    if (loop?.id === binding.loopRunId && loop.projectId === binding.projectId && loop.taskId === binding.childTaskId &&
      ["exhausted", "cancelled", "superseded"].includes(loop.status)) {
      throw Object.assign(new Error("Child termination requires lifecycle reconciliation; no execution proof was accepted"), { code: "smart_team_terminal_reconciliation_required" });
    }
    if (!attempt || !node || !agent || !loop || !child || attempt.id !== binding.loopNodeAttemptId || attempt.loopNodeRunId !== binding.loopNodeRunId ||
      node.id !== binding.loopNodeRunId || node.loopRunId !== binding.loopRunId || node.nodeKey !== binding.loopNodeKey ||
      loop.id !== binding.loopRunId || loop.loopVersionId !== binding.loopVersionId || loop.projectId !== binding.projectId || loop.taskId !== binding.childTaskId ||
      child.id !== binding.childTaskId || child.projectId !== binding.projectId || child.parentTaskId !== binding.parentTaskId ||
      record(child.scopePolicy)?.smartTeamWorkerAttemptKey !== smartTeamWorkerAttemptKey(binding) || attempt.agentRunId !== binding.agentRunId || agent.id !== binding.agentRunId ||
      agent.taskId !== null || agent.projectId !== binding.projectId || agent.loopRunId !== binding.loopRunId || agent.loopNodeRunId !== binding.loopNodeRunId ||
      agent.attempt !== binding.childAttempt || attempt.attempt !== binding.childAttempt || node.attemptCount !== binding.childAttempt ||
      agent.leaseGeneration !== binding.leaseGeneration || smartTeamIdentityDigest("agent", agent.agentProfileId) !== binding.executorId) return ignore("wrong_execution_binding");
    if (loop.status !== "completed" && loop.status !== "failed") return ignore("waiting");
    const terminal = loop.status === "completed" ? "succeeded" : "failed";
    if (!loop.finishedAt) return ignore("uncommitted_result");
    if (attempt.executorType !== "local" || ![terminal, ...(terminal === "failed" ? ["blocked"] : [])].includes(attempt.status) || agent.status !== terminal || node.status !== terminal ||
      !attempt.finishedAt || !agent.finishedAt || !node.finishedAt) return ignore("uncommitted_result");
    const result = loopNodeResultSchema.safeParse(attempt.result);
    if (!result.success || result.data.outcome !== (terminal === "succeeded" ? "success" : "failure")) return ignore("invalid_proof");
    const checkpoint = record(attempt.checkpoint);
    if (!text(checkpoint?.completedCommandId, 128) || checkpoint?.resultFingerprint !== fingerprintJsonValue(attempt.result) ||
      fingerprintJsonValue(agent.structuredResult) !== fingerprintJsonValue(attempt.result) ||
      attempt.outputFingerprint !== fingerprintJsonValue(result.data.output) || fingerprintJsonValue(node.structuredOutput) !== fingerprintJsonValue(result.data.output)) return ignore("invalid_proof");
    const [parent, row] = await Promise.all([
      tx.task.findUnique({ where: { id: binding.parentTaskId } }),
      tx.smartTeamRunRecord.findFirst({ where: { id: binding.parentRunId, definitionId: binding.definitionId, publishedVersion: binding.teamVersion,
        taskDigest: smartTeamIdentityDigest("task", binding.parentTaskId), definition: { projectDigest: smartTeamIdentityDigest("project", binding.projectId) } } }),
    ]);
    if (!parent || parent.id !== binding.parentTaskId || parent.projectId !== binding.projectId || record(parent.scopePolicy)?.smartTeamRunId !== binding.parentRunId ||
      !["todo", "in_progress", "in_review"].includes(parent.statusCategory)) return ignore("parent_not_active");
    const state = row?.state as unknown as SmartTeamRun | null;
    if (!row || row.taskDigest !== smartTeamIdentityDigest("task", parent.id) || row.publishedVersion !== binding.teamVersion || row.definitionId !== binding.definitionId ||
      !state || state.schemaVersion !== 1 || state.version !== row.publishedVersion || state.revision !== row.stateRevision ||
      !Array.isArray(state.steps) || !Array.isArray(state.events) || !Array.isArray(state.receipts) || !Array.isArray(state.definition?.steps) ||
      state.steps.length !== state.definition.steps.length || !state.definition.steps.every((step, index) => state.steps[index]?.key === step.key)) return ignore("invalid_parent_state");
    let live = dependencies.livePolicy;
    if (!live) {
      // A completed lease proves past execution, but current project/profile grants can still revoke the authority to advance its parent.
      const allowed = await tx.projectLoopBinding.findFirst({ where: { id: loop.bindingId ?? "", projectId: binding.projectId, status: "enabled", activeVersionId: binding.loopVersionId },
        select: { allowedAgentProfileIds: true, allowedProviders: true } });
      const profile = await tx.agentProfile.findUnique({ where: { id: agent.agentProfileId }, select: { provider: true, status: true } });
      const ready = !!allowed && profile?.status === "active" && Array.isArray(allowed.allowedAgentProfileIds) && allowed.allowedAgentProfileIds.includes(agent.agentProfileId) &&
        Array.isArray(allowed.allowedProviders) && allowed.allowedProviders.includes(profile.provider);
      live = { eligibleHumanIds: new Set(), readyExecutorIds: new Set(ready ? [binding.executorId] : []) };
    }
    const plan = reconcileSmartTeamWorkerAttempt({ projectId: binding.projectId, parentRunId: binding.parentRunId, expectedTeamVersion: binding.teamVersion, binding, state,
      policy: { ...live, actor: { kind: "executor", id: binding.executorId }, canOperate: false, now: input.now.toISOString() }, fact: {
        projectId: loop.projectId!, taskId: child.id, loopRunId: loop.id, loopNodeRunId: node.id, nodeKey: node.nodeKey, loopVersionId: loop.loopVersionId!, agentRunId: agent.id,
        leaseGeneration: agent.leaseGeneration, attempt: attempt.attempt, status: terminal, outcome: result.data.outcome, verifiedTerminalArtifact: result.data.output,
      } });
    if (plan.kind === "rejected") return ignore(plan.reason);
    if (plan.kind === "noop") return plan.reason === "already_applied" ? { handled: true, duplicate: true, revision: state.revision } : ignore("waiting");
    const statusCategory = plan.state.steps.some((step) => step.status === "waiting_gate") ? "in_review" : "in_progress";
    const commandId = `st-result-${createHash("sha256").update(JSON.stringify([event.id, attempt.id, binding.leaseGeneration])).digest("hex")}`;
    await executeTaskCommand({ db: { $transaction: (operation) => operation(tx as unknown as TaskCommandTx) } as TaskCommandDb,
      command: { commandId, correlationId: `smart-team:${binding.parentRunId}`, causationId: event.id, actor: { type: "system", id: smartTeamExecutionActor },
        expectedVersion: parent.version, issuedAt: input.now, payload: { runId: binding.parentRunId, revision: plan.state.revision } }, taskId: parent.id,
      eventType: "task.smart_team_progress", eventPayload: { runId: binding.parentRunId, revision: plan.state.revision, status: statusCategory },
      activity: { id: commandId, type: "smart_team_progress", actorType: "system", message: "智能团队执行证据已核验并更新流转" },
      async persist() {
        const changed = await tx.smartTeamRunRecord.updateMany({ where: { id: binding.parentRunId, definitionId: binding.definitionId, stateRevision: plan.previousRevision,
          taskDigest: smartTeamIdentityDigest("task", parent.id), publishedVersion: binding.teamVersion }, data: { state: JSON.parse(JSON.stringify(plan.state)) as Prisma.InputJsonValue, stateRevision: plan.state.revision } });
        if (changed.count !== 1) throw new OrchestrationPersistenceError("version_conflict", "Smart-team parent run changed");
        const updated = await tx.task.updateMany({ where: { id: parent.id, projectId: binding.projectId, version: parent.version, statusCategory: parent.statusCategory },
          data: { version: { increment: 1 }, statusCategory, status: statusCategory === "in_review" ? "verifying" : "active" } });
        if (updated.count !== 1) throw new OrchestrationPersistenceError("version_conflict", "Smart-team parent task changed");
        if (plan.artifacts.length) await tx.artifact.createMany({ data: plan.artifacts.map((artifact) => ({ id: artifact.id, projectId: binding.projectId, taskId: parent.id,
          loopRunId: binding.loopRunId, loopNodeRunId: binding.loopNodeRunId, agentRunId: binding.agentRunId, type: smartTeamWorkerProofType,
          storageKey: `smart-team-proof/${artifact.id}`, checksum: artifact.checksum, byteSize: BigInt(Buffer.from(artifact.bytes, "base64").length), mimeType: "text/markdown",
          metadata: { bytes: artifact.bytes, originalName: `${artifact.key}.md`, key: artifact.key, runId: binding.parentRunId, parentRunId: binding.parentRunId, stepKey: binding.stepKey, round: binding.round,
            attempt: binding.attempt, loopNodeAttemptId: binding.loopNodeAttemptId, leaseGeneration: binding.leaseGeneration, scanStatus: "pending_scan" } })) });
        return { rows: 1, result: { revision: plan.state.revision } };
      },
    });
    return { handled: true, duplicate: false, revision: plan.state.revision };
  });
}
