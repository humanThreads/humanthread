import { createHash } from "node:crypto";
import {
  publishSmartTeamDefinition,
  type SmartTeamDefinition,
  type SmartTeamPublishPolicy,
  type SmartTeamPublishResult,
} from "./smart-team-definition";

type BoundDefinition = Extract<SmartTeamPublishResult, { ok: true }>["definition"];
type BoundStep = BoundDefinition["steps"][number];
export type SmartTeamRunActor = { kind: "human" | "executor" | "platform"; id: string };

export interface SmartTeamRunEvidence {
  key: string;
  artifactId: string;
  version: string;
  environment: string;
}

export interface SmartTeamRunEvidenceRef extends SmartTeamRunEvidence {
  producerStepKey: string;
  producerRound: number;
  producerAttempt: number;
  recordedAt: string;
}

export type SmartTeamStepStatus = "pending" | "queued" | "running" | "waiting_gate" | "succeeded" | "failed" | "stopped" | "recorded";
export interface SmartTeamStepAttempt {
  round: number;
  attempt: number;
  status: "open" | "succeeded" | "failed" | "stopped" | "returned" | "invalidated";
  openedAt: string;
  finishedAt?: string;
  actorId?: string;
  actorKind?: SmartTeamRunActor["kind"];
  inputs: SmartTeamRunEvidenceRef[];
  outputs: SmartTeamRunEvidenceRef[];
  reason?: string;
  invalidatedByRound?: number;
  callbackFingerprint?: string;
}

export interface SmartTeamRunStep {
  key: string;
  round: number;
  attempt: number;
  status: SmartTeamStepStatus;
  assigneeId?: string;
  attempts: SmartTeamStepAttempt[];
}

export interface SmartTeamRunEvent {
  type: "step_queued" | "step_started" | "step_succeeded" | "step_failed" | "step_retried" | "step_reassigned" |
    "step_stopped" | "step_invalidated" | "gate_opened" | "gate_approved" | "gate_returned" | "rework_requested" |
    "pause_requested" | "paused" | "resumed" | "handoff_recorded";
  at?: string;
  stepKey?: string;
  round?: number;
  attempt?: number;
  actorId?: string;
  assigneeId?: string;
  returnTo?: string;
  reason?: string;
}

export interface SmartTeamRun {
  readonly schemaVersion: 1;
  readonly version: number;
  readonly definition: BoundDefinition;
  revision: number;
  round: number;
  phase: "active" | "pausing" | "paused";
  reworkTargets: string[];
  steps: SmartTeamRunStep[];
  events: SmartTeamRunEvent[];
  receipts: { commandId: string; fingerprint: string }[];
}

export interface SmartTeamRunLivePolicy extends SmartTeamPublishPolicy {
  /** Only nodes with actual application handlers are eligible; default is not configured. */
  readyPlatformStepKeys?: ReadonlySet<string>;
}

/** Build from authenticated server policy, not from values supplied by a browser or callback body. */
export interface SmartTeamRunContext extends SmartTeamRunLivePolicy {
  actor: SmartTeamRunActor;
  canOperate: boolean;
  now: string;
}

type CommandId = { commandId: string };
type Revision = { expectedRevision: number };
export interface SmartTeamStepToken { stepKey: string; round: number; attempt: number }
export type SmartTeamRunCommand = CommandId & (
  | (Revision & ({ type: "pause" } | { type: "resume" }))
  | (Revision & SmartTeamStepToken & ({ type: "start_step" } | { type: "retry_step" }
    | { type: "reassign_step"; assigneeId: string; reason: string }
    | { type: "return_failed_step"; returnTo: string; reason: string }))
  | (SmartTeamStepToken & ({ type: "complete_step"; outputs: readonly SmartTeamRunEvidence[] }
    | { type: "fail_step"; reason: string } | { type: "acknowledge_pause" }))
  | (Revision & SmartTeamStepToken & { type: "decide_gate"; reviewedEvidence: readonly SmartTeamRunEvidenceRef[] } & (
    | { decision: "approve"; outputs: readonly SmartTeamRunEvidence[] }
    | { decision: "return"; returnTo: string; reason: string }))
);

export type SmartTeamRunError = "invalid_command" | "command_conflict" | "forbidden" | "stale_revision" | "stale_attempt" |
  "step_not_found" | "invalid_transition" | "evidence_mismatch" | "invalid_reason" | "invalid_return_target" | "executor_not_configured";
export type SmartTeamRunResult =
  | { ok: true; run: SmartTeamRun; duplicate: boolean }
  | { ok: false; run: SmartTeamRun; code: SmartTeamRunError };

export interface SmartTeamRunInspection {
  status: "running" | "awaiting_gate" | "awaiting_acceptance" | "blocked" | "pausing" | "paused" | "rework" | "accepted";
  blockers: { stepKey: string; code: "step_failed" | "executor_not_configured" | "missing_approver" | "missing_human_assignee"; reason?: string }[];
  queuedStepKeys: string[];
  pendingGateKeys: string[];
}

function attemptOf(step: SmartTeamRunStep): SmartTeamStepAttempt | undefined {
  const last = step.attempts.at(-1);
  return last?.round === step.round && last.attempt === step.attempt ? last : undefined;
}

function bindingIds(run: SmartTeamRun, graph: BoundStep, step: SmartTeamRunStep): readonly string[] {
  return step.assigneeId ? [step.assigneeId] : run.definition.roles.find((role) => role.key === graph.roleKey)?.memberIds ?? [];
}

function stepActorAllowed(run: SmartTeamRun, graph: BoundStep, step: SmartTeamRunStep, context: SmartTeamRunContext): boolean {
  const { actor } = context;
  if (graph.kind === "handoff") return false;
  if (step.assigneeId || graph.kind === "human" || graph.kind === "gate") {
    return actor.kind === "human" && context.eligibleHumanIds.has(actor.id) && bindingIds(run, graph, step).includes(actor.id);
  }
  if (graph.kind === "platform") return actor.kind === "platform";
  return actor.kind === "executor" && context.readyExecutorIds.has(actor.id) && bindingIds(run, graph, step).includes(actor.id);
}

function ancestorKeys(run: SmartTeamRun, start: string): Set<string> {
  const parents = new Map(run.definition.steps.map((step) => [step.key, step.dependsOn]));
  const result = new Set<string>();
  const queue = [...(parents.get(start) ?? [])];
  for (const key of queue) {
    if (result.has(key)) continue;
    result.add(key);
    queue.push(...(parents.get(key) ?? []));
  }
  return result;
}

function resolvedInputs(run: SmartTeamRun, graph: BoundStep): SmartTeamRunEvidenceRef[] | undefined {
  if (!graph.dependsOn.every((key) => run.steps.find((step) => step.key === key)?.status === "succeeded")) return;
  const artifacts = new Map<string, SmartTeamRunEvidenceRef>();
  const ancestors = ancestorKeys(run, graph.key);
  for (const step of run.steps) {
    if (!ancestors.has(step.key) || step.status !== "succeeded") continue;
    const attempt = attemptOf(step);
    if (attempt?.status !== "succeeded" || attempt.invalidatedByRound !== undefined) continue;
    for (const output of attempt.outputs) artifacts.set(output.key, output);
  }
  const results = [...new Set(graph.inputs)].map((key) => artifacts.get(key));
  if (results.every((result) => result !== undefined)) return results.map((result) => ({ ...result }));
}

function addEvent(run: SmartTeamRun, type: SmartTeamRunEvent["type"], at?: string, step?: SmartTeamRunStep, data?: Partial<SmartTeamRunEvent>) {
  run.events.push({ type, ...(at !== undefined && { at }), ...(step && { stepKey: step.key, round: step.round, attempt: step.attempt }), ...data });
}

function advance(run: SmartTeamRun, now?: string) {
  if (run.phase === "pausing" && !run.steps.some((step) => step.status === "running")) {
    run.phase = "paused";
    addEvent(run, "paused", now);
  }
  if (run.phase !== "active") return;
  for (const [index, graph] of run.definition.steps.entries()) {
    const step = run.steps[index]!;
    if (step.status !== "pending") continue;
    const inputs = resolvedInputs(run, graph);
    if (!inputs) continue;
    if (graph.kind === "gate") {
      // Valid published acceptance gates have ancestors and so cannot open at initial creation without a timestamp.
      if (!now) continue;
      step.status = "waiting_gate";
      step.attempts.push({ round: step.round, attempt: step.attempt, status: "open", openedAt: now, inputs, outputs: [] });
      addEvent(run, "gate_opened", now, step);
    } else if (graph.kind === "handoff") {
      step.status = "recorded";
      addEvent(run, "handoff_recorded", now, step);
    } else {
      step.status = "queued";
      addEvent(run, "step_queued", now, step);
    }
  }
}

/** Call with a published snapshot. Does not launch an executor, open a browser, or deploy anything. */
export function createSmartTeamRun(input: { version: number; definition: BoundDefinition; now?: string }): SmartTeamRun {
  const definition: SmartTeamDefinition = {
    name: input.definition.name,
    roles: input.definition.roles.map(({ key, name, kind, memberIds }) => ({ key, name, kind, memberIds: [...memberIds] })),
    steps: input.definition.steps.map(({ key, name, kind, roleKey, finalAcceptance, dependsOn, inputs, outputs }) => ({
      key, name, kind, ...(roleKey && { roleKey }), ...(finalAcceptance && { finalAcceptance }),
      dependsOn: [...dependsOn], inputs: [...inputs], outputs: [...outputs],
    })),
  };
  // Reuse published snapshot validation/freezing; live permission is checked separately on every command.
  if (!Number.isSafeInteger(input.version) || input.version < 1) throw new Error("A valid published smart-team version is required");
  const bound = publishSmartTeamDefinition({ definition, revision: 1, expectedRevision: 1, lastPublishedVersion: input.version - 1,
    mayManageProject: true, policy: {
      eligibleHumanIds: new Set(definition.roles.filter((role) => role.kind === "human").flatMap((role) => role.memberIds)),
      readyExecutorIds: new Set(definition.roles.filter((role) => role.kind === "agent").flatMap((role) => role.memberIds)),
    } });
  if (!bound.ok) throw new Error("A valid published smart-team version is required");
  if (input.now !== undefined && !Number.isFinite(Date.parse(input.now))) throw new Error("A valid smart-team dispatch timestamp is required");
  const run: SmartTeamRun = { schemaVersion: 1, version: input.version, definition: bound.definition, revision: 1, round: 1, phase: "active", reworkTargets: [],
    steps: definition.steps.map(({ key }) => ({ key, round: 1, attempt: 1, status: "pending", attempts: [] })), events: [], receipts: [] };
  // Opening an input-free early gate is possible even though the final acceptance gate must have inputs.
  if (input.now === undefined && definition.steps.some(({ kind, dependsOn }) => kind === "gate" && !dependsOn.length)) {
    throw new Error("An initial smart-team gate requires a dispatch timestamp");
  }
  advance(run, input.now);
  return run;
}

const meaningful = (input: unknown, max = 256): input is string => typeof input === "string" && input.trim().length > 0 && input.length <= max;
const baseEvidenceFields = (ref: SmartTeamRunEvidence) => [ref.key, ref.artifactId, ref.version, ref.environment];
const refFields = (ref: SmartTeamRunEvidenceRef) => [...baseEvidenceFields(ref), ref.producerStepKey, ref.producerRound, ref.producerAttempt, ref.recordedAt];
const evidenceSet = <T>(refs: readonly T[], toFields: (value: T) => unknown[]) => refs.map((ref) => JSON.stringify(toFields(ref))).sort();
const isBaseEvidence = (ref: unknown): ref is SmartTeamRunEvidence => typeof ref === "object" && ref !== null &&
  ["key", "artifactId", "version", "environment"].every((field) => meaningful(Reflect.get(ref, field)));
const isFullEvidence = (ref: unknown): ref is SmartTeamRunEvidenceRef => isBaseEvidence(ref) &&
  meaningful(Reflect.get(ref, "producerStepKey")) && Number.isSafeInteger(Reflect.get(ref, "producerRound")) &&
  Number.isSafeInteger(Reflect.get(ref, "producerAttempt")) && meaningful(Reflect.get(ref, "recordedAt"));

function goodEvidence<T>(refs: readonly T[], guard: (ref: unknown) => boolean) {
  return Array.isArray(refs) && refs.length <= 128 && refs.every(guard);
}

function matchesObserved(observed: readonly SmartTeamRunEvidenceRef[], inputs: readonly SmartTeamRunEvidenceRef[]) {
  return goodEvidence(observed, isFullEvidence) && observed.length === inputs.length &&
    JSON.stringify(evidenceSet(observed, refFields)) === JSON.stringify(evidenceSet(inputs, refFields));
}

function captureOutputs(graph: BoundStep, step: SmartTeamRunStep, outputs: readonly SmartTeamRunEvidence[], now: string): SmartTeamRunEvidenceRef[] | undefined {
  if (!goodEvidence(outputs, isBaseEvidence) || graph.outputs.length !== outputs.length) return;
  const expected = new Set(graph.outputs);
  if (!outputs.every(({ key }) => expected.delete(key))) return;
  return outputs.map(({ key, artifactId, version, environment }) => ({ key, artifactId, version, environment, producerStepKey: step.key,
    producerRound: step.round, producerAttempt: step.attempt, recordedAt: now }));
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function commandPayload(command: SmartTeamRunCommand): unknown[] | undefined {
  switch (command.type) {
    case "pause": case "resume": return [command.expectedRevision];
    case "start_step": case "retry_step": return [command.expectedRevision];
    case "acknowledge_pause": return [];
    case "fail_step": return [command.reason];
    case "reassign_step": return [command.expectedRevision, command.assigneeId, command.reason];
    case "return_failed_step": return [command.expectedRevision, command.returnTo, command.reason];
    case "complete_step": return goodEvidence(command.outputs, isBaseEvidence) ? [evidenceSet(command.outputs, baseEvidenceFields)] : undefined;
    case "decide_gate": {
      if (!goodEvidence(command.reviewedEvidence, isFullEvidence)) return;
      const evidence = evidenceSet(command.reviewedEvidence, refFields);
      if (command.decision === "approve" && goodEvidence(command.outputs, isBaseEvidence)) {
        return [command.expectedRevision, command.decision, evidence, evidenceSet(command.outputs, baseEvidenceFields)];
      }
      if (command.decision === "return") return [command.expectedRevision, command.decision, evidence, command.returnTo, command.reason];
    }
  }
}

function invalidate(run: SmartTeamRun, target: string, now: string) {
  run.round += 1;
  const round = run.round;
  const affected = new Set(run.steps.filter(({ key }) => key === target || ancestorKeys(run, key).has(target)).map(({ key }) => key));
  run.reworkTargets = [...run.reworkTargets.filter((key) => !affected.has(key)), target];
  for (const step of run.steps) {
    if (!affected.has(step.key)) continue;
    const previous = attemptOf(step);
    if (previous) {
      previous.invalidatedByRound = round;
      if (previous.status === "open") {
        previous.status = "invalidated";
        previous.finishedAt = now;
      }
      addEvent(run, "step_invalidated", now, step);
    }
    step.status = "pending";
    step.round = round;
    step.attempt += 1;
  }
}

/**
 * Pure transition; persist `result.run` with a CAS against the loaded `run.revision`. On a persistence clash, reload and reapply
 * verified callbacks so sibling results commute. The service must bind task/run scope, validate artifact ownership and inject actual
 * execution, cancellation and platform actions. A queued step and a handoff event are records only (not external side effects).
 */
export function applySmartTeamRunCommand(run: SmartTeamRun, command: SmartTeamRunCommand, context: SmartTeamRunContext): SmartTeamRunResult {
  const reject = (code: SmartTeamRunError): SmartTeamRunResult => ({ ok: false, run, code });
  const duplicate = (): SmartTeamRunResult => ({ ok: true, run, duplicate: true });
  const { type, commandId } = command;
  const { now, actor } = context;
  if (!meaningful(commandId) || !meaningful(actor.id) || !Number.isFinite(Date.parse(now))) return reject("invalid_command");
  const isStep = "stepKey" in command;
  const graph = isStep ? run.definition.steps.find(({ key }) => key === command.stepKey) : undefined;
  const index = isStep ? run.steps.findIndex(({ key }) => key === command.stepKey) : -1;
  const step = run.steps[index];
  const previous = step && attemptOf(step);
  if (isStep && (!graph || !step)) return reject("step_not_found");
  const callback = type === "complete_step" || type === "fail_step" || type === "acknowledge_pause";
  if (type === "pause" || type === "resume" || type === "retry_step" || type === "reassign_step" || type === "return_failed_step") {
    if (actor.kind !== "human" || !context.canOperate) return reject("forbidden");
  } else if (graph && step && type !== "acknowledge_pause") {
    if (!stepActorAllowed(run, graph, step, context)) return reject("forbidden");
    if (graph.kind === "platform" && !step.assigneeId && !context.readyPlatformStepKeys?.has(graph.key)) return reject("executor_not_configured");
  }
  const payload = commandPayload(command);
  if (!payload) return reject(type === "complete_step" || type === "decide_gate" ? "evidence_mismatch" : "invalid_command");
  const origin = [actor.kind, actor.id, type, ...(isStep ? [command.stepKey, command.round, command.attempt] : [])];
  const fingerprint = digest([...origin, ...payload]);
  const receipt = run.receipts.find((entry) => entry.commandId === commandId);
  if (receipt) return receipt.fingerprint === fingerprint ? duplicate() : reject("command_conflict");
  if ("expectedRevision" in command && command.expectedRevision !== run.revision) return reject("stale_revision");
  if (isStep && step && (command.round !== step.round || command.attempt !== step.attempt)) return reject("stale_attempt");
  if (callback && (previous?.actorId !== actor.id || previous.actorKind !== actor.kind)) return reject("forbidden");
  if (callback && previous?.callbackFingerprint) return previous.callbackFingerprint === fingerprint ? duplicate() : reject("command_conflict");

  // Copy only mutable state; the bound definition never changes on any command.
  const { definition, ...mutable } = run;
  const next: SmartTeamRun = { ...structuredClone(mutable), definition };
  const current = next.steps[index];
  const iteration = current && attemptOf(current);
  const actorData = { actorId: actor.id };
  const finish = (attempt: SmartTeamStepAttempt, status: SmartTeamStepAttempt["status"], outputs: SmartTeamRunEvidenceRef[], reason?: string) => {
    Object.assign(attempt, { status, finishedAt: now, actorId: actor.id, actorKind: actor.kind, outputs, ...(reason !== undefined && { reason }),
      ...(callback && { callbackFingerprint: fingerprint }) });
  };
  const returnTarget = (from: string, to: string) => ancestorKeys(next, from).has(to);

  switch (type) {
    case "pause":
      if (next.phase !== "active" || next.steps.every(({ status }) => status === "succeeded" || status === "recorded")) return reject("invalid_transition");
      next.phase = "pausing";
      addEvent(next, "pause_requested", now, undefined, actorData);
      break;
    case "resume":
      if (next.phase !== "paused") return reject("invalid_transition");
      next.phase = "active";
      for (const step of next.steps.filter(({ status }) => status === "stopped")) {
        step.status = "pending";
        step.attempt += 1;
      }
      addEvent(next, "resumed", now, undefined, actorData);
      break;
    case "start_step": {
      if (!current || !graph || current.status !== "queued" || next.phase !== "active") return reject("invalid_transition");
      const inputs = resolvedInputs(next, graph);
      if (!inputs) return reject("evidence_mismatch");
      current.status = "running";
      current.attempts.push({ round: current.round, attempt: current.attempt, status: "open", openedAt: now,
        actorId: actor.id, actorKind: actor.kind, inputs, outputs: [] });
      addEvent(next, "step_started", now, current, actorData);
      break;
    }
    case "complete_step": case "fail_step": case "acknowledge_pause": {
      if (!current || !graph || !iteration || current.status !== "running" || iteration.status !== "open") return reject("invalid_transition");
      if (type === "acknowledge_pause") {
        if (next.phase !== "pausing") return reject("invalid_transition");
        current.status = "stopped";
        finish(iteration, "stopped", []);
        addEvent(next, "step_stopped", now, current, actorData);
      } else if (type === "fail_step") {
        if (!meaningful(command.reason, 2000)) return reject("invalid_reason");
        const reason = command.reason.trim();
        current.status = "failed";
        finish(iteration, "failed", [], reason);
        addEvent(next, "step_failed", now, current, { ...actorData, reason });
      } else {
        const outputs = captureOutputs(graph, current, command.outputs, now);
        if (!outputs) return reject("evidence_mismatch");
        current.status = "succeeded";
        finish(iteration, "succeeded", outputs);
        addEvent(next, "step_succeeded", now, current, actorData);
      }
      break;
    }
    case "decide_gate": {
      if (!current || !graph || graph.kind !== "gate" || !iteration || current.status !== "waiting_gate" || next.phase !== "active") {
        return reject("invalid_transition");
      }
      if (!matchesObserved(command.reviewedEvidence, iteration.inputs)) return reject("evidence_mismatch");
      if (command.decision === "approve") {
        const outputs = captureOutputs(graph, current, command.outputs, now);
        if (!outputs) return reject("evidence_mismatch");
        current.status = "succeeded";
        finish(iteration, "succeeded", outputs);
        addEvent(next, "gate_approved", now, current, actorData);
      } else {
        if (!meaningful(command.reason, 2000)) return reject("invalid_reason");
        if (!returnTarget(current.key, command.returnTo)) return reject("invalid_return_target");
        const reason = command.reason.trim();
        finish(iteration, "returned", [], reason);
        addEvent(next, "gate_returned", now, current, { ...actorData, reason, returnTo: command.returnTo });
        invalidate(next, command.returnTo, now);
      }
      break;
    }
    case "retry_step": case "reassign_step": case "return_failed_step": {
      if (!current || current.status !== "failed" || next.phase !== "active") return reject("invalid_transition");
      if (type === "return_failed_step") {
        if (!meaningful(command.reason, 2000)) return reject("invalid_reason");
        if (!returnTarget(current.key, command.returnTo)) return reject("invalid_return_target");
        addEvent(next, "rework_requested", now, current, { ...actorData, returnTo: command.returnTo, reason: command.reason.trim() });
        invalidate(next, command.returnTo, now);
      } else {
        if (type === "reassign_step" && !context.eligibleHumanIds.has(command.assigneeId)) return reject("forbidden");
        if (type === "reassign_step" && !meaningful(command.reason, 2000)) return reject("invalid_reason");
        current.attempt += 1;
        current.status = "pending";
        if (type === "reassign_step") current.assigneeId = command.assigneeId;
        advance(next, now);
        if (type === "reassign_step") addEvent(next, "step_reassigned", now, current, { ...actorData, assigneeId: command.assigneeId, reason: command.reason.trim() });
        else addEvent(next, "step_retried", now, current, actorData);
      }
      break;
    }
  }
  if (current?.status === "succeeded") next.reworkTargets = next.reworkTargets.filter((key) => key !== current.key);
  advance(next, now);
  next.revision += 1;
  next.receipts.push({ commandId, fingerprint });
  return { ok: true, duplicate: false, run: next };
}

/** Derive the same run status for flow, detail and team workbench; live eligibility may change without a new graph version. */
export function inspectSmartTeamRun(run: SmartTeamRun, live: SmartTeamRunLivePolicy): SmartTeamRunInspection {
  const blockers: SmartTeamRunInspection["blockers"] = [];
  const queuedStepKeys: string[] = [];
  const pendingGateKeys: string[] = [];
  let accepted = false;
  let awaitingAcceptance = false;
  for (const [index, step] of run.steps.entries()) {
    const graph = run.definition.steps[index]!;
    if (step.status === "succeeded" && graph.finalAcceptance) accepted = true;
    if (step.status === "failed") {
      const reason = attemptOf(step)?.reason;
      blockers.push({ stepKey: step.key, code: "step_failed", ...(reason && { reason }) });
    }
    if (step.status !== "queued" && step.status !== "waiting_gate" && step.status !== "running") continue;
    const human = Boolean(step.assigneeId) || graph.kind === "human" || graph.kind === "gate";
    const eligible = human ? live.eligibleHumanIds : live.readyExecutorIds;
    const active = attemptOf(step)?.actorId;
    const candidates = bindingIds(run, graph, step);
    const ready = graph.kind === "platform" && !step.assigneeId
      ? live.readyPlatformStepKeys?.has(graph.key)
      : active ? eligible.has(active) && candidates.includes(active) : candidates.some((id) => eligible.has(id));
    if (!ready) {
      blockers.push({ stepKey: step.key, code: graph.kind === "gate" ? "missing_approver" : human ? "missing_human_assignee" : "executor_not_configured" });
    } else if (run.phase === "active") {
      if (step.status === "queued") queuedStepKeys.push(step.key);
      if (step.status === "waiting_gate") {
        pendingGateKeys.push(step.key);
        if (graph.finalAcceptance) awaitingAcceptance = true;
      }
    }
  }
  const status = run.phase === "pausing" ? "pausing" : run.phase === "paused" ? "paused" : accepted ? "accepted" :
    blockers.length ? "blocked" : awaitingAcceptance ? "awaiting_acceptance" : pendingGateKeys.length ? "awaiting_gate" :
    run.reworkTargets.length ? "rework" : "running";
  return { status, blockers, queuedStepKeys, pendingGateKeys };
}
