import { createHash } from "node:crypto";
import { applySmartTeamRunCommand, type SmartTeamRun, type SmartTeamRunContext, type SmartTeamRunError } from "./smart-team-run";
import { projectSmartTeamWorkerFact, type SmartTeamWorkerBinding, type SmartTeamWorkerFact, type SmartTeamWorkerProjection } from "./smart-team-worker-proof";

type ProjectionError = Extract<SmartTeamWorkerProjection, { kind: "rejected" }>["code"];
interface WorkerArtifact { id: string; key: string; bytes: string; checksum: string }
export type SmartTeamReconciliation =
  | { kind: "noop"; reason: "waiting" | "already_applied" }
  | { kind: "rejected"; reason: ProjectionError | SmartTeamRunError }
  | { kind: "apply"; previousRevision: number; state: SmartTeamRun; artifacts: WorkerArtifact[] };

/** A plan only. Callers must load both sides from trusted persistence and commit it with a parent revision CAS. */
export function reconcileSmartTeamWorkerAttempt(input: {
  parentRunId: string;
  projectId: string;
  expectedTeamVersion: number;
  binding: SmartTeamWorkerBinding;
  state: SmartTeamRun;
  fact: SmartTeamWorkerFact;
  policy: SmartTeamRunContext;
}): SmartTeamReconciliation {
  const { binding, policy, state: before } = input;
  const reject = (reason: ProjectionError | SmartTeamRunError): SmartTeamReconciliation => ({ kind: "rejected", reason });
  if (binding.projectId !== input.projectId || binding.parentRunId !== input.parentRunId || before.version !== input.expectedTeamVersion) {
    return reject("wrong_execution_binding");
  }
  const graph = before.definition.steps.find((step) => step.key === binding.stepKey);
  const step = before.steps.find((entry) => entry.key === binding.stepKey);
  if (!graph || !step) return reject("step_not_found");
  const role = before.definition.roles.find((entry) => entry.key === graph.roleKey);
  if (graph.kind !== "agent" || role?.kind !== "agent" || step.assigneeId || !role.memberIds.includes(binding.executorId) ||
    !policy.readyExecutorIds.has(binding.executorId) || policy.actor.kind !== "executor" || policy.actor.id !== binding.executorId) return reject("forbidden");
  if (step.round !== binding.round || step.attempt !== binding.attempt) return reject("stale_attempt");
  if (graph.outputs.length !== binding.expectedKeys.length || !graph.outputs.every((key) => binding.expectedKeys.includes(key))) return reject("invalid_proof");
  const projected = projectSmartTeamWorkerFact(binding, input.fact);
  if (projected.kind === "waiting") return { kind: "noop", reason: "waiting" };
  if (projected.kind === "rejected") return reject(projected.code);
  const token = { stepKey: binding.stepKey, round: binding.round, attempt: binding.attempt };
  let state = before;
  if (step.status === "queued") {
    // Trusted terminal persistence proves the child did run. Until a worker-start
    // event is consumed separately, this records when that fact was reconciled.
    const started = applySmartTeamRunCommand(state, { ...token, type: "start_step", commandId: `${projected.commandId}:observed`, expectedRevision: before.revision }, policy);
    if (!started.ok) return reject(started.code);
    state = started.run;
  }
  const artifacts: WorkerArtifact[] = projected.kind === "success" ? projected.outputs.map(({ key, body, checksum }) => ({
    id: `st_worker_${createHash("sha256").update(JSON.stringify([projected.commandId, key, checksum])).digest("hex")}`,
    key, bytes: Buffer.from(body).toString("base64"), checksum,
  })) : [];
  const result = projected.kind === "failure"
    ? applySmartTeamRunCommand(state, { ...token, type: "fail_step", commandId: projected.commandId, reason: projected.reason }, policy)
    : applySmartTeamRunCommand(state, { ...token, type: "complete_step", commandId: projected.commandId,
      outputs: artifacts.map(({ key, id, checksum }) => ({ key, artifactId: id, version: checksum, environment: "worker_verified" })) }, policy);
  if (!result.ok) return reject(result.code);
  if (result.duplicate) return { kind: "noop", reason: "already_applied" };
  return { kind: "apply", previousRevision: before.revision, state: result.run, artifacts };
}
