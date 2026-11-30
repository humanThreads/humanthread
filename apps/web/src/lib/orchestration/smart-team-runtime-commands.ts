import { createHash } from "node:crypto";
import { assertCanChangeTaskStatus, assertCanWriteProject, executeTaskCommand, prisma, smartTeamIdentityDigest, TaskAccessError, type TaskCommandTx } from "@humanthread/db";
import { applySmartTeamRunCommand, inspectSmartTeamRun, type SmartTeamRun, type SmartTeamRunCommand, type SmartTeamRunContext,
  type SmartTeamRunError, type SmartTeamRunEvidence, type SmartTeamStepToken } from "@humanthread/orchestration-core";
import type { Prisma } from "@prisma/client";
import { requireUserTaskWrites } from "@/lib/tasks/task-rollout";
import { getSmartTeamLivePolicy } from "./smart-team-dispatch";
import { readSmartTeamRun } from "./smart-team-run-read";
import { resolveSmartTeamHumanUserIds, resolveSmartTeamPermission } from "./smart-team-project";
import { createSmartTeamProof, matchesSmartTeamProofReference, SMART_TEAM_PROOF_ID, SMART_TEAM_PROOF_TYPE, type SmartTeamProof } from "./smart-team-proof";

interface Actor { projectId: string; userId: string; runId: string }
interface SmartTask { id: string; projectId: string | null; version: number; statusCategory: string; assigneeUserId?: string | null }
interface RuntimeModel { definitionId: string; state: SmartTeamRun; task: SmartTask }
interface ArtifactChoice { key: string; artifactId: string }
export type SmartTeamHumanCommand =
  | Exclude<SmartTeamRunCommand, { type: "complete_step" | "decide_gate" }>
  | ({ type: "complete_step"; commandId: string; evidence: ArtifactChoice[] } & SmartTeamStepToken)
  | Omit<Extract<SmartTeamRunCommand, { type: "decide_gate"; decision: "approve" }>, "outputs">
  | Extract<SmartTeamRunCommand, { type: "decide_gate"; decision: "return" }>;
type TaskStatus = "in_progress" | "in_review" | "completed";
interface ProofSource { actor: Actor; state: SmartTeamRun; step: SmartTeamStepToken; openedAt: string }
interface RunMutation { actor: Actor; commandId: string; action: SmartTeamHumanCommand["type"]; record: RuntimeModel; previous: SmartTeamRun; next: SmartTeamRun; status: TaskStatus; now: string; proofs: SmartTeamProof[] }
export interface SmartTeamRuntimeDependencies {
  load(actor: Actor): Promise<RuntimeModel | null>;
  policy(actor: Actor, task: SmartTask): Promise<SmartTeamRunContext>;
  verifyOutputs(task: Pick<SmartTask, "id" | "projectId">, choices: ArtifactChoice[], source: ProofSource): Promise<{ outputs: SmartTeamRunEvidence[]; proofs: SmartTeamProof[] } | null>;
  verifyGate?(actor: Actor, model: RuntimeModel, request: Extract<SmartTeamHumanCommand, { decision: "approve" }>): Promise<boolean>;
  persist(mutation: RunMutation): Promise<boolean>;
}
const errorText: Record<SmartTeamRunError | "not_found", string> = {
  not_found: "找不到此任务流转", forbidden: "你没有权限操作此节点", invalid_command: "操作参数无效", command_conflict: "此操作编号已用于其他请求",
  stale_revision: "任务状态已发生变化，请重新加载后再试", stale_attempt: "该工序已进入新的尝试，请重新加载", step_not_found: "找不到该工序",
  invalid_transition: "此状态不能执行该操作", evidence_mismatch: "证据不在此任务中或已过期，请重新检查", invalid_reason: "请填写操作理由",
  invalid_return_target: "只能退回到前置工序", executor_not_configured: "执行器尚未配置",
};
export class SmartTeamRuntimeError extends Error {
  constructor(readonly code: keyof typeof errorText) { super(errorText[code]); this.name = "SmartTeamRuntimeError"; }
}
const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");

export async function actOnSmartTeamRun(actor: Actor, request: SmartTeamHumanCommand, deps: SmartTeamRuntimeDependencies = defaults) {
  const record = await deps.load(actor);
  if (!record || record.task.projectId !== actor.projectId) throw new SmartTeamRuntimeError("not_found");
  const { state } = record;
  const policy = await deps.policy(actor, record.task);
  if (policy.actor.kind !== "human" || (request.type === "acknowledge_pause" && !policy.eligibleHumanIds.has(policy.actor.id))) throw new SmartTeamRuntimeError("forbidden");
  const trialStep = state.definition.steps.find((step) => step.key === "deliver-evidence" && step.outputs.includes("manual-proof"));
  const finalGate = trialStep && state.definition.steps.find((step) => step.finalAcceptance);
  if (request.type === "reassign_step" && request.stepKey === trialStep?.key && state.definition.roles.some((role) =>
    role.key === finalGate?.roleKey && role.memberIds.includes(request.assigneeId))) throw new SmartTeamRuntimeError("forbidden");
  if (request.type === "decide_gate" && request.decision === "approve" && request.stepKey === finalGate?.key &&
    state.steps.find((step) => step.key === trialStep?.key)?.attempts.at(-1)?.actorId === policy.actor.id) throw new SmartTeamRuntimeError("forbidden");
  let command: SmartTeamRunCommand;
  let proofs: SmartTeamProof[] = [];
  if (request.type === "complete_step") {
    const { evidence, ...fields } = request;
    const step = state.steps.find((entry) => entry.key === request.stepKey);
    const attempt = step?.attempts.at(-1);
    if (!step || request.round !== step.round || request.attempt !== step.attempt) throw new SmartTeamRuntimeError("stale_attempt");
    if (!attempt || attempt.actorKind !== "human" || attempt.actorId !== policy.actor.id || !policy.eligibleHumanIds.has(policy.actor.id)) {
      throw new SmartTeamRuntimeError("forbidden");
    }
    const verified = await deps.verifyOutputs({ id: record.task.id, projectId: record.task.projectId }, evidence,
      { actor, state, step: { stepKey: step.key, round: step.round, attempt: step.attempt }, openedAt: attempt.openedAt });
    if (!verified) throw new SmartTeamRuntimeError("evidence_mismatch");
    proofs = verified.proofs;
    command = { ...fields, outputs: verified.outputs };
  } else if (request.type === "decide_gate" && request.decision === "approve") {
    const gate = state.definition.steps.find((step) => step.key === request.stepKey);
    const outputs = (gate?.outputs ?? []).map((key): SmartTeamRunEvidence => {
      const digest = hash([actor.runId, request.stepKey, request.round, request.attempt, key, policy.actor.id,
        [...request.reviewedEvidence].sort((a, b) => a.key.localeCompare(b.key))]);
      // This is an internal approval record, not a synthetic external artifact or an authorization to deploy.
      return { key, artifactId: `approval:${digest}`, environment: "human_review", version: digest };
    });
    command = { ...request, outputs };
  } else command = request;
  const result = applySmartTeamRunCommand(state, command, policy);
  if (!result.ok) throw new SmartTeamRuntimeError(result.code);
  const inspection = inspectSmartTeamRun(result.run, policy);
  if (!result.duplicate) {
    if (["cancelled", "completed"].includes(record.task.statusCategory)) throw new SmartTeamRuntimeError("invalid_transition");
    if (request.type === "decide_gate" && request.decision === "approve" && deps.verifyGate && !await deps.verifyGate(actor, record, request)) {
      throw new SmartTeamRuntimeError("evidence_mismatch");
    }
    const status = inspection.status === "accepted" ? "completed" : inspection.status === "awaiting_gate" || inspection.status === "awaiting_acceptance" ? "in_review" : "in_progress";
    if (!await deps.persist({ actor, action: request.type, commandId: request.commandId, record, previous: state, next: result.run, status, now: policy.now, proofs })) {
      throw new SmartTeamRuntimeError("stale_revision");
    }
  }
  return { revision: result.run.revision, status: inspection.status, duplicate: result.duplicate };
}

export async function resolveSmartTeamRunPolicy(actor: Actor, task: SmartTask): Promise<SmartTeamRunContext> {
    let allowed = true; let mayManage = false;
    try { mayManage = ["owner", "maintainer"].includes((await assertCanWriteProject(actor)).role); }
    catch (error) {
      if (!(error instanceof Error) || !["Project not found", "Project access denied", "Project write access denied", "Invalid project space", "Invalid space ownership"].includes(error.message)) throw error;
      allowed = false;
    }
    let canOperate = allowed && (mayManage || actor.userId === task.assigneeUserId);
    if (canOperate) {
      try { await assertCanChangeTaskStatus({ userId: actor.userId, taskId: task.id }); }
      catch (error) { if (!(error instanceof TaskAccessError)) throw error; canOperate = false; }
    }
    return { ...await getSmartTeamLivePolicy(actor.projectId), canOperate, now: new Date().toISOString(),
      actor: { kind: "human", id: smartTeamIdentityDigest("human", actor.userId) } };
}

const defaults: SmartTeamRuntimeDependencies = {
  async load(actor) {
    if (!await resolveSmartTeamPermission(actor)) return null;
    return readSmartTeamRun(actor);
  },
  policy: resolveSmartTeamRunPolicy,
  async verifyOutputs(task, choices, { actor, state, step, openedAt }) {
    if (choices.length > 8 || !task.projectId) return null;
    const current = state.steps.find(({ key }) => key === step.stepKey)?.attempts.at(-1);
    if (current?.status === "succeeded") {
      const rows = await prisma.artifact.findMany({ where: { id: { in: current.outputs.map((proof) => proof.artifactId) }, taskId: task.id,
        projectId: task.projectId, type: SMART_TEAM_PROOF_TYPE }, select: { id: true, metadata: true } });
      if (choices.length !== current.outputs.length || choices.some((choice) => !current.outputs.some((proof) => {
        const row = rows.find(({ id }) => id === proof.artifactId)?.metadata;
        return proof.key === choice.key && row && typeof row === "object" && "sourceId" in row && row.sourceId === choice.artifactId;
      }))) return null;
      return { outputs: current.outputs, proofs: [] };
    }
    const proofs: SmartTeamProof[] = [];
    for (const { key, artifactId } of choices) {
      const proof = await createSmartTeamProof({ ...step, projectId: task.projectId, taskId: task.id, userId: actor.userId, runId: actor.runId, openedAt, key, attachmentId: artifactId });
      if (!proof) return null;
      proofs.push(proof);
    }
    return { outputs: proofs.map(({ id, checksum, metadata }) => ({ key: metadata.key, artifactId: id, version: checksum, environment: "manual_attachment" })), proofs };
  },
  async verifyGate(actor, record, request) {
    const run = record.state;
    const gate = run.steps.find((step) => step.key === request.stepKey)?.attempts.at(-1);
    if (!gate || gate.status !== "open") return false;
    const inputs = [...gate.inputs];
    const validated = new Set<string>();
    for (const ref of inputs) {
      if (validated.has(ref.artifactId)) continue;
      validated.add(ref.artifactId);
      const origin = run.steps.find((step) => step.key === ref.producerStepKey);
      const attempt = origin?.attempts.find((item) => item.round === ref.producerRound && item.attempt === ref.producerAttempt);
      if (!origin || origin.status !== "succeeded" || origin.round !== ref.producerRound || origin.attempt !== ref.producerAttempt ||
        attempt?.status !== "succeeded" || attempt.invalidatedByRound !== undefined ||
        !attempt.outputs.some((output) => output.key === ref.key && output.artifactId === ref.artifactId && output.version === ref.version)) return false;
      if (ref.environment === "human_review") { inputs.push(...attempt.inputs); continue; }
      const row = await prisma.artifact.findFirst({ where: { id: ref.artifactId, taskId: record.task.id, projectId: actor.projectId },
        select: { type: true, metadata: true, checksum: true, byteSize: true } });
      if (!row || row.checksum !== ref.version) return false;
      if (ref.environment === "worker_verified" && !/^st_worker_[a-f0-9]{64}$/.test(ref.artifactId)) return false;
      if (SMART_TEAM_PROOF_ID.test(ref.artifactId) && !matchesSmartTeamProofReference(ref.artifactId, row, { runId: actor.runId, stepKey: ref.producerStepKey,
        round: ref.producerRound, attempt: ref.producerAttempt, key: ref.key })) return false;
    }
    return true;
  },
  async persist(input) {
    requireUserTaskWrites();
    const { actor, commandId, record, previous, next, status } = input;
    const id = `smart-team-step-${hash([actor.projectId, actor.runId, actor.userId, commandId])}`;
    const task = record.task;
    const fingerprint = next.receipts.find((receipt) => receipt.commandId === commandId)?.fingerprint;
    if (!fingerprint) throw new Error("Smart-team command receipt is missing");
    const didReassign = input.action === "reassign_step" && next.events.at(-1)?.type === "step_reassigned";
    const assignee = didReassign ? next.events.at(-1)?.assigneeId : undefined;
    const reassignUsers = assignee ? await resolveSmartTeamHumanUserIds(actor.projectId, new Set([assignee])) : [];
    if (didReassign && reassignUsers.length !== 1) throw new SmartTeamRuntimeError("forbidden");
    try {
      const persisted = await executeTaskCommand({ command: { commandId: id, correlationId: id, issuedAt: new Date(input.now), expectedVersion: task.version,
        actor: { id: actor.userId, type: "user" }, payload: { status, runRevision: next.revision } }, taskId: task.id,
        eventType: "task.smart_team_progress", eventPayload: { runId: actor.runId, status, revision: next.revision },
        activity: { id, type: "smart_team_progress", actorType: "user", actorUserId: actor.userId, message: "智能团队任务流转已更新" },
        async persist(taskTx) {
          const tx = taskTx as TaskCommandTx & Pick<Prisma.TransactionClient, "smartTeamRunRecord" | "artifact">;
          const changed = await tx.smartTeamRunRecord.updateMany({ where: { id: actor.runId, definitionId: record.definitionId,
            stateRevision: previous.revision, taskDigest: smartTeamIdentityDigest("task", task.id) },
            data: { state: JSON.parse(JSON.stringify(next)) as Prisma.InputJsonObject, stateRevision: next.revision } });
          if (changed.count !== 1) return { rows: 0, result: fingerprint };
          const updated = await tx.task.updateMany({ where: { id: task.id, projectId: actor.projectId, version: task.version },
            data: { statusCategory: status, status: status === "in_review" ? "verifying" : status === "in_progress" ? "active" : "completed",
              version: { increment: 1 }, ...(status === "completed" && { completedAt: new Date(input.now) }) } });
          if (updated.count !== 1) return { rows: 0, result: fingerprint };
          if (input.proofs.length) await tx.artifact.createMany({ data: input.proofs });
          for (const userId of reassignUsers) {
            await tx.taskMember.upsert({ where: { taskId_userId: { taskId: task.id, userId } },
              create: { id: smartTeamIdentityDigest("task", JSON.stringify([task.id, userId, "member"])), taskId: task.id, userId, role: "participant" },
              update: { role: "participant" } });
          }
          return { rows: updated.count, result: fingerprint };
        },
      });
      if (persisted !== fingerprint) throw new SmartTeamRuntimeError("command_conflict");
      return true;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && (error.code === "version_conflict" || error.code === "P2002")) return false;
      throw error;
    }
  },
};
