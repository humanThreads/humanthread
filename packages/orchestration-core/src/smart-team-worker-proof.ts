import { createHash } from "node:crypto";

/** A server-created binding pinned to one particular parent attempt and one child node. Never parse it from an HTTP result. */
export interface SmartTeamWorkerBinding {
  projectId: string;
  parentRunId: string;
  stepKey: string;
  round: number;
  attempt: number;
  childTaskId: string;
  loopRunId: string;
  loopNodeRunId: string;
  loopNodeKey: string;
  loopVersionId: string;
  executorId: string;
  agentRunId: string;
  leaseGeneration: number;
  childAttempt: number;
  expectedKeys: readonly string[];
}

/** These fields must come from committed database facts after worker/session/lease validation, not a browser or a raw callback. */
export interface SmartTeamWorkerFact {
  projectId: string;
  taskId: string;
  loopRunId: string;
  loopNodeRunId: string;
  nodeKey: string;
  loopVersionId: string;
  agentRunId: string;
  leaseGeneration: number;
  attempt: number;
  status: string;
  outcome: string;
  verifiedTerminalArtifact: unknown;
}

interface Output { key: string; body: string; checksum: string }
interface Projected { commandId: string; executorId: string; stepKey: string; round: number; attempt: number }
export type SmartTeamWorkerProjection = { kind: "waiting" }
  | { kind: "rejected"; code: "wrong_execution_binding" | "invalid_fact" | "invalid_proof" }
  | ({ kind: "failure"; reason: string } & Projected)
  | ({ kind: "success"; outputs: Output[] } & Projected);

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const positiveInteger = (value: number) => Number.isSafeInteger(value) && value > 0;
const outputKey = /^[a-z][a-z0-9-]{0,63}$/;
const maxBytesPerOutput = 32 * 1024;
const maxKeys = 8;

export function isSmartTeamControlledTaskScope(scope: unknown): boolean {
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) return false;
  return Boolean(("smartTeamRunId" in scope && typeof scope.smartTeamRunId === "string" && /^[a-f0-9]{32}$/.test(scope.smartTeamRunId)) ||
    ("smartTeamWorkerAttemptKey" in scope && typeof scope.smartTeamWorkerAttemptKey === "string" && /^[a-f0-9]{64}$/.test(scope.smartTeamWorkerAttemptKey)));
}

export function smartTeamWorkerAttemptKey(binding: Pick<SmartTeamWorkerBinding, "projectId" | "parentRunId" | "stepKey" | "round" | "attempt">) {
  return hash(JSON.stringify(["smart-team-worker:v1", binding.projectId, binding.parentRunId, binding.stepKey, binding.round, binding.attempt]));
}

/** Pure projection of a narrow, text-only result. It never starts a Worker, writes a file, or promotes a workflow. */
export function projectSmartTeamWorkerFact(binding: SmartTeamWorkerBinding, fact: SmartTeamWorkerFact): SmartTeamWorkerProjection {
  if (fact.projectId !== binding.projectId || fact.taskId !== binding.childTaskId || fact.loopRunId !== binding.loopRunId ||
    fact.loopNodeRunId !== binding.loopNodeRunId || fact.nodeKey !== binding.loopNodeKey || fact.loopVersionId !== binding.loopVersionId ||
    fact.agentRunId !== binding.agentRunId || fact.leaseGeneration !== binding.leaseGeneration || fact.attempt !== binding.childAttempt) {
    return { kind: "rejected", code: "wrong_execution_binding" };
  }
  if (!positiveInteger(binding.round) || !positiveInteger(binding.attempt) || !positiveInteger(fact.leaseGeneration) ||
    !positiveInteger(fact.attempt) || !fact.agentRunId || !binding.executorId || !outputKey.test(binding.stepKey) ||
    !binding.expectedKeys.length || binding.expectedKeys.length > maxKeys || new Set(binding.expectedKeys).size !== binding.expectedKeys.length ||
    !binding.expectedKeys.every((key) => outputKey.test(key))) return { kind: "rejected", code: "invalid_fact" };
  if (!['succeeded', 'failed', 'cancelled', 'timed_out'].includes(fact.status)) return { kind: "waiting" };
  const transition = { executorId: binding.executorId, stepKey: binding.stepKey, round: binding.round, attempt: binding.attempt,
    commandId: `st-worker-${hash(JSON.stringify([smartTeamWorkerAttemptKey(binding), fact.loopNodeRunId, fact.agentRunId, fact.leaseGeneration, fact.attempt, fact.status]))}` };
  if (fact.status !== "succeeded") return { kind: "failure", ...transition, reason: "子工序未成功完成" };
  if (fact.outcome !== "success") return { kind: "rejected", code: "invalid_fact" };
  const artifact = fact.verifiedTerminalArtifact;
  if (!artifact || typeof artifact !== "object" || (Object.getPrototypeOf(artifact) !== Object.prototype && Object.getPrototypeOf(artifact) !== null) ||
    Object.keys(artifact).length !== binding.expectedKeys.length) return { kind: "rejected", code: "invalid_proof" };
  const outputs: Output[] = [];
  for (const key of binding.expectedKeys) {
    const body = Object.getOwnPropertyDescriptor(artifact, key)?.value;
    if (typeof body !== "string" || Buffer.byteLength(body) > maxBytesPerOutput || !body.trim() || body.includes("\0")) {
      return { kind: "rejected", code: "invalid_proof" };
    }
    outputs.push({ key, body, checksum: hash(body) });
  }
  return { kind: "success", ...transition, outputs };
}
