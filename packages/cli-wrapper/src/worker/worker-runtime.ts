import { enableThreadMemory, type CodexAppServerStartInput } from "./app-server-client";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseDocument } from "yaml";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { lstat, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import type { LiveSessionJournal } from "@humanthread/live-session-journal";
import type { GatewayCredentialGrant } from "./gateway-client";
import type { WorkerDeliveryEvidence, WorkerGitSyncResult, WorkerWorktreePreparation } from "./worker-worktree";
import type { WorkerWorktreePhaseEvent } from "./worker-worktree";
import type {
  WorkerLiveSessionConnector,
  WorkerLiveSessionPhase,
} from "./live-session-connector";
import { redactWorkerPayload, type WorkerOutboxRecord } from "./worker-outbox";
import type {
  WorkerHarnessTurnInput,
  WorkerNormalizedRunEvent,
  WorkerHarnessSession,
  WorkerProviderHarness,
  WorkerProviderSessionHarness,
} from "./provider-harness";
import { isWorkerProviderSessionHarness } from "./provider-harness";
import {
  projectLoopLockV2Schema,
  projectLoopManifestV2Schema,
  readProjectLoopStageContract,
  resolveStageResources,
  validateStageOutput,
  type ProjectLoopStageContract,
  type ResolvedStageResources,
} from "@humanthread/project-loop-sync";
import { validateJsonSchemaValue } from "@humanthread/orchestration-core";
import { createProviderLiveSession, type ProviderLiveSession } from "./provider-live-session";
import {
  workerExecutionIdentitySchema,
  pluginExecutionResumeSchema,
  runGraphSnapshotSchema,
  runGraphSnapshotV2Schema,
  stableNodeId,
  type WorkerExecutionIdentity,
  type WorkerNetworkPolicyObservation,
  type WorkerResourceObservation,
  isValidWorkerBranchName,
  isWorkerBranchPattern,
  matchesWorkerBranchPattern,
  RUNTIME_CHECKLIST_PROTOCOL_PROMPT,
  parseRuntimeChecklistMessage,
  parseRuntimeChecklistUpdatesMessage,
  withWorkerCommunicationLanguage,
  normalizeAgentProvider,
  isAgentProvider,
  type LoopFailureEnvelope,
  type ProjectMcpRuntimeServer,
  type AgentProvider,
  type PluginWorkerCapability,
  type PluginExecutionResume,
  type WorkerExecutionSnapshot,
} from "@humanthread/shared";
import {
  extractPluginArchive,
  inspectCachedPluginPackage as inspectCachedPluginExtraction,
  removePluginPackage,
  runPluginProcess,
  validatePluginJsonSchema,
  type PluginRunOutcome,
} from "./plugin-runtime";
import { inspectPluginPackage, pluginManifestSchema } from "@humanthread/plugin-sdk";
import { summarizeMultiTurn } from "./smart-team-multi-turn";
import { createWorkerLogSink, type WorkerLogSink } from "./worker-log-sink";
import { assertRemoteConnectorPermission, assertRemoteConnectorResources, resolveRemoteConnectorCredential, resolveRemoteConnectorEndpoint, runRemoteConnector } from "./plugin-remote-connector";

export type { WorkerExecutionSnapshot } from "@humanthread/shared";

export type PluginRuntimeExecutor = (input: {
  plugin: NonNullable<WorkerExecutionSnapshot["plugin"]>;
  input: unknown;
  config: unknown;
  attemptId: string;
  resume?: PluginExecutionResume;
  signal?: AbortSignal;
}) => Promise<PluginRunOutcome>;

export function parseWorkerExecutionSnapshot(value: unknown): WorkerExecutionSnapshot | null {
  return parseExecutionSnapshot(value);
}

export function parseGatewayWorkerAssignment(value: unknown): LinuxWorkerAssignment | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Partial<LinuxWorkerAssignment>;
  if (typeof candidate.agentRunId !== "string"
    || typeof candidate.loopRunId !== "string"
    || typeof candidate.loopNodeRunId !== "string"
    || typeof candidate.loopNodeAttemptId !== "string"
    || !Number.isInteger(candidate.attemptNo)
    || !Number.isInteger(candidate.leaseGeneration)
    || !Number.isInteger(candidate.acceptedThroughSequence)
    || typeof candidate.prompt !== "string"
    || !parseExecutionSnapshot(candidate.executionSnapshot)
    || !candidate.executionCredentials
    || typeof candidate.executionCredentials !== "object"
    || typeof candidate.executionCredentials.apiKey !== "string") return null;
  return candidate as LinuxWorkerAssignment;
}

/**
 * The answer a human already gave for this node before the previous Attempt
 * died. It is delivered with the assignment so the stage continues instead of
 * asking the same question twice (spec 7.2).
 */
export type ResumedPageAnswer = {
  interactionId: string;
  submissionId: string;
  answers: Record<string, unknown>;
  body: string;
  submittedAt: string;
};

/**
 * The human's resolution of the runtime intervention that paused this node.
 * Delivered with the assignment so the re-armed Attempt continues from the
 * decision instead of asking the same question again.
 */
export type InterventionDecisionHandoff = {
  interactionId: string;
  /** `terminate` ends the Run, so only the two resuming actions reach a Worker. */
  action: "resume_checkpoint" | "route_upstream";
  reason: string;
  actorUserId: string;
  decidedAt: string;
};

export type LinuxWorkerAssignment = {
  executionIdentity?: WorkerExecutionIdentity;
  agentRunId: string;
  loopRunId: string;
  loopNodeRunId: string;
  loopNodeAttemptId: string;
  attemptNo: number;
  leaseGeneration: number;
  acceptedThroughSequence: number;
  prompt: string;
  inputSnapshot?: unknown;
  resumedPageAnswer?: ResumedPageAnswer;
  interventionDecision?: InterventionDecisionHandoff;
  /** Authenticated handoff for restarting the same plugin Attempt after a wait. */
  pluginWaitResume?: PluginExecutionResume;
  /** Provider session metadata saved by a previous Attempt. */
  checkpointSnapshot?: unknown;
  /** Frozen Loop node contract, including its output schema. */
  node?: unknown;
  /**
   * Stable Codex home scope for this stage: the same task retry must inherit
   * the previous Attempt's memory, and different tasks must not share one
   * SQLite-backed Codex home.
   */
  memoryScopeKey?: string;
  /** Where the scope came from; `agent_run` means every fallback missed. */
  memoryScopeSource?: "task" | "loop_version" | "project" | "agent_run";
  executionSnapshot: WorkerExecutionSnapshot;
  /**
   * 智能团队执行尝试身份。存在时表示这是团队工序而非 Loop 节点：
   * 使用独立工作目录，不要求仓库与分支。
   */
  smartTeamAttempt?: {
    attemptId: string;
    requestId: string;
    capabilityId: string;
    capabilityVersionId: string;
    objective: string;
    idempotencyKey: string;
    /**
     * 多轮执行计划：负责人规划后由网关下发。
     * 存在时按轮次驱动（负责人轮/角色轮），每轮产出单独回传。
     */
    turns?: Array<{
      id: string;
      kind: "lead_plan" | "role" | "lead_summary";
      prompt: string;
      roleKey?: string;
      roleName?: string;
    }>;
  };
  /**
   * 日志落盘作用域：网关显式下发，Worker 据此写 `/logs/.../worker.jsonl`。
   * 缺失时不落盘（不回退到猜测路径）。
   */
  workerLogScope?: {
    companyRef?: string;
    projectSlug: string;
    taskShortId: string;
  };
  /** Exact project credentials this Attempt may ask the gateway for. */
  credentialRequirements?: Array<{
    name: string;
    purpose: "database" | "git" | "license" | "mcp" | "other";
    version: number;
  }>;
  executionCredentials: { apiKey: string; environment?: Record<string, string> };
  stageRef?: {
    loopDefinitionId: string;
    loopVersionId: string;
    nodeId: string;
    subloopId: string;
  };
  stagePackageRequired?: boolean;
  runGraphSnapshot?: unknown;
  checklistMcp?: { url: string };
  projectMcp?: { servers: ProjectMcpRuntimeServer[] };
  liveSession?: {
    sessionId: string;
    relayUrl: string;
    authorization: string;
    initialCols: number;
    initialRows: number;
  };
};

export type WorkerValidationAssignment = {
  id: string;
  kind: "worker_validation";
  sideEffect: false;
};

export type WorkerSession = {
  poolId: string;
  sessionToken: string;
};

export type WorkerLifecycleEvent = {
  agentRunId: string;
  loopRunId: string;
  loopNodeRunId: string;
  loopNodeAttemptId: string;
  attemptNo: number;
  leaseGeneration: number;
  sequence: number;
  eventType: string;
  occurredAt: string;
  payloadSummary: unknown;
};

export type WorkerResult = {
  agentRunId: string;
  loopRunId: string;
  loopNodeRunId: string;
  loopNodeAttemptId: string;
  attemptNo: number;
  leaseGeneration: number;
  result: {
    outcome: "success" | "failure";
    output: unknown;
    artifactRefs: string[];
    effectReceipts: unknown[];
    failure?: {
      status: "FAILED" | "NEEDS_CLARIFICATION" | "TIMEOUT" | "OUTPUT_PARSE_FAILED";
      code: string;
      summary: string;
      categoryHint?: "transient_technical" | "dependency_unavailable" | "requirement_unclear" | "permission_or_policy" | "deterministic_execution" | "business_validation" | "cancelled" | "unknown";
      retryHint?: {
        recommended: boolean;
        reason: string;
      };
      evidence: unknown[];
      occurredAt: string;
    };
  };
};

type WorkerLease = Pick<LinuxWorkerAssignment, "agentRunId" | "leaseGeneration">;

const REVIEW_ARTIFACT_PATH = /^generated\/reviews\/.+\.html?$/iu;

/**
 * Durable phase-transition event type. The platform validates the same payload
 * shape against `loopExecutionPhaseSchema` and stores the newest snapshot on
 * the Loop attempt, which is what the Loop page reads after a reload.
 */
const EXECUTION_PHASE_EVENT_TYPE = "loop.node.execution_phase_changed";

/**
 * The Worker owns the workspace, so a review page written by the Agent only
 * reaches the platform when the Worker uploads it. Without this step the
 * approval that follows silently loses the review HTML.
 */
async function uploadReviewArtifacts(
  activeSession: WorkerSession,
  assignment: LinuxWorkerAssignment,
  cwd: string,
  dependencies: {
    collectReviewArtifacts?: (cwd: string) => Promise<ReadonlyArray<{ relativePath: string; content: string }>>;
    uploadArtifact?: WorkerApi["uploadArtifact"];
    assertActive?: () => void;
  },
  declaredPaths?: readonly string[],
): Promise<{ artifactRefs: string[]; failures: Array<{ relativePath: string; code: string }> }> {
  const collect = dependencies.collectReviewArtifacts;
  const upload = dependencies.uploadArtifact;
  if (!collect || !upload) return { artifactRefs: [], failures: [] };
  dependencies.assertActive?.();
  const collected = await collect(cwd);
  dependencies.assertActive?.();
  // A task branch is shared by every stage, so the review directory also holds
  // pages committed by earlier batches. Uploading all of them buries the
  // current page in unrelated history, so honor the stage's declared artifact
  // list when it named any review page.
  const declared = declaredPaths === undefined
    ? null
    : new Set(declaredPaths.filter((path) => REVIEW_ARTIFACT_PATH.test(path)));
  const storageKeys: string[] = [];
  const failures: Array<{ relativePath: string; code: string }> = [];
  let sequence = 0;
  for (const artifact of collected) {
    if (!REVIEW_ARTIFACT_PATH.test(artifact.relativePath)) continue;
    if (declared && declared.size > 0 && !declared.has(artifact.relativePath)) continue;
    let uploaded: { storageKey: string } | null = null;
    let failure: unknown = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      dependencies.assertActive?.();
      try {
        uploaded = await upload.call(dependencies.uploadArtifact, activeSession, {
          agentRunId: assignment.agentRunId,
          loopRunId: assignment.loopRunId,
          loopNodeRunId: assignment.loopNodeRunId,
          loopNodeAttemptId: assignment.loopNodeAttemptId,
          attemptNo: assignment.attemptNo,
          leaseGeneration: assignment.leaseGeneration,
          commandId: `artifact:${assignment.loopNodeAttemptId}:${++sequence}`,
          relativePath: artifact.relativePath,
          content: artifact.content,
        });
        dependencies.assertActive?.();
        break;
      } catch (error) {
        dependencies.assertActive?.();
        failure = error;
      }
    }
    if (!uploaded?.storageKey) {
      // The Codex turn itself already succeeded. A missing or unwritable review
      // page is a degraded, operator-visible artifact rather than a reason to
      // rewrite a completed turn as a failure and trigger a retry loop.
      const code = failure && typeof failure === "object" && typeof Reflect.get(failure, "code") === "string"
        ? String(Reflect.get(failure, "code"))
        : "review_artifact_upload_failed";
      failures.push({ relativePath: artifact.relativePath, code });
      continue;
    }
    storageKeys.push(uploaded.storageKey);
  }
  return { artifactRefs: storageKeys, failures };
}

export type WorkerApi = {
  register(input: {
    instanceId: string;
    poolName?: string;
    runtime?: "docker" | "kubernetes";
    taskGroupName?: string;
    capabilities: Record<string, unknown>;
    pluginCapabilities?: PluginWorkerCapability[];
    resources?: WorkerResourceObservation;
    networkPolicies?: WorkerNetworkPolicyObservation[];
    assetKinds?: Array<"text" | "image" | "video" | "node">;
    secretScopes?: Array<"project" | "company">;
    requestedConcurrency: number;
    processEpoch: string;
    codexProfile?: string;
    codexVersion?: string;
  }): Promise<WorkerSession>;
  claim(session: WorkerSession): Promise<{
    assignment: LinuxWorkerAssignment | WorkerValidationAssignment | null;
    liveSession?: {
      sessionId: string;
      kind: "worker";
      projectId: string;
      taskId: string | null;
      executionPolicy: "direct";
      relayUrl: string;
      authorization: string;
      initialCols: number;
      initialRows: number;
      runtime: {
        provider: AgentProvider;
        endpoint: string;
        apiKey: string;
        model: string;
        reasoningEffort: string;
        projectMcpServers?: ProjectMcpRuntimeServer[];
        projectMcpEnvironment?: Record<string, string>;
      };
    };
  }>;
  /**
   * Requests only the named credentials after an assignment is accepted. A
   * Gateway adapter returns short-lived grants; values stay in execution
   * memory and are never written back to the assignment or durable delivery.
   */
  requestCredentials?(
    session: WorkerSession,
    requirements: readonly NonNullable<LinuxWorkerAssignment["credentialRequirements"]>[number][],
  ): Promise<GatewayCredentialGrant[]>;
  downloadPluginPackage?(session: WorkerSession, input: {
    agentRunId: string;
    packageVersionId: string;
    signal?: AbortSignal;
  }): Promise<Uint8Array>;
  acknowledgeValidationChallenge?(session: WorkerSession, assignment: WorkerValidationAssignment): Promise<void>;
  /**
   * `processEpoch` is the runtime's own identity, not something the platform
   * hands back: sending it lets the platform renew a lease that outlived its
   * TTL when the same process reconnects.
   */
  heartbeat(session: WorkerSession, assignment: WorkerLease, identity: { processEpoch: string }): Promise<void>;
  reportEvent(session: WorkerSession, event: WorkerLifecycleEvent): Promise<void>;
  reportResult(session: WorkerSession, result: WorkerResult): Promise<void>;
  /**
   * Uploads a review HTML Artifact produced in the Worker workspace. The
   * platform persists it as `Artifact(type=review_html)` and returns the
   * storage key that the terminal result must carry in `artifactRefs`, so the
   * approval that follows can render the review page.
   */
  uploadArtifact?(session: WorkerSession, input: {
    agentRunId: string;
    loopRunId: string;
    loopNodeRunId: string;
    loopNodeAttemptId: string;
    attemptNo: number;
    leaseGeneration: number;
    commandId: string;
    relativePath: string;
    content: string;
  }): Promise<{ storageKey: string; relativePath: string }>;
  currentSequence?(session: WorkerSession, assignment: LinuxWorkerAssignment): Promise<number>;
  /**
   * Reports whether a direct LiveSession is still active on the platform. A
   * Worker cannot learn about an ended or expired session from the terminal
   * itself, so without this probe a TUI can outlive its session and hold the
   * worker's only concurrency slot indefinitely.
   */
  isSessionActive?(session: WorkerSession, sessionId: string): Promise<boolean>;
  /**
   * Mints a fresh execution ticket for one LiveSession. Claim-time tickets
   * expire after 60 seconds, so a relay reconnect must ask for a new one
   * instead of retrying a dead URL forever.
   */
  liveSessionExecutionTicket?(session: WorkerSession, sessionId: string): Promise<{
    relayUrl: string;
    authorization: string;
    expiresAt: string;
  }>;
  /**
   * Confirms to the platform that this TUI received one human page submission
   * and resumed the same attempt. Only this acknowledgement restores the Loop;
   * the platform never resumes a page interaction on its own.
   */
  acknowledgeTuiPageCallback?(session: WorkerSession, input: {
    agentRunId: string;
    interactionId: string;
    submissionId: string;
    leaseGeneration: number;
    commandId: string;
  }): Promise<{ status: "running" | "duplicate"; loopRunId: string; loopNodeRunId: string }>;
};

type AppServer = {
  start(input: CodexAppServerStartInput): Promise<void>;
  request(method: string, params?: unknown): Promise<unknown>;
  subscribe(listener: (event: { method: string; params: unknown }) => void): () => void;
  stop(): Promise<void>;
  endpoint?(): string | null;
};

function workerBuiltInAction(value: unknown): "worker.git.sync" | null {
  const node = record(value);
  return node?.type === "platform_action"
    && node.executionTarget === "worker"
    && node.action === "worker.git.sync"
    ? "worker.git.sync"
    : null;
}

type WorkerOutbox = {
  enqueue(input: { type: string; payload: unknown }): Promise<void>;
  read(): Promise<WorkerOutboxRecord[]>;
  acknowledge(recordIds: readonly string[]): Promise<void>;
};

export type WorkerRuntime = {
  tick(): Promise<void>;
  drain(): Promise<void>;
  state(): "registering" | "idle" | "claimed" | "preparing" | "running" | "draining" | "degraded" | "offline";
};

function workerError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/**
 * One process generation per Worker process. The platform compares it against
 * the session and run it recorded to tell a reconnect apart from a replaced
 * process, so it must stay stable for the whole process lifetime.
 */
export function createWorkerProcessEpoch(randomUuid: () => string = randomUUID): string {
  return createHash("md5").update(randomUuid()).digest("hex");
}

export type CodexRuntimeResolution = {
  executable: string;
  /** `pvc` when the pinned version lives on the Worker state directory. */
  source: "pvc" | "image_baseline";
  version: string | null;
};

/**
 * Picks the Codex executable for this Worker: the PVC runtime installed by the
 * entrypoint for the resolved profile version, or the image baseline when that
 * version was never installed. A missing version is reported by the caller
 * instead of silently substituting another one.
 */
export function resolveCodexExecutable(input: {
  stateDirectory: string;
  version: string | null;
  /** Absolute path the entrypoint verified and exported, when it has one. */
  executablePath?: string;
  exists?: (path: string) => boolean;
}): CodexRuntimeResolution {
  const exists = input.exists ?? existsSync;
  if (input.version === null) {
    return { executable: "codex", source: "image_baseline", version: null };
  }
  if (input.executablePath) {
    // The entrypoint only exports this after verifying the reported version,
    // so it is authoritative; re-statting it here would reject a path the
    // installer just wrote.
    return { executable: input.executablePath, source: "pvc", version: input.version };
  }
  const derived = join(input.stateDirectory, "codex-runtime", input.version, "node_modules", ".bin", "codex");
  return exists(derived)
    ? { executable: derived, source: "pvc", version: input.version }
    : { executable: "codex", source: "image_baseline", version: input.version };
}

async function defaultEnsureDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
}

function executionPrompt(assignment: LinuxWorkerAssignment): string {
  const identity = JSON.stringify({
    agentRunId: assignment.agentRunId,
    loopRunId: assignment.loopRunId,
    loopNodeRunId: assignment.loopNodeRunId,
    loopNodeAttemptId: assignment.loopNodeAttemptId,
    attemptNo: assignment.attemptNo,
    leaseGeneration: assignment.leaseGeneration,
  });
  const prompt = `${assignment.prompt}\n\n## 当前执行身份\n${identity}\n调用人工会话或运行干预工具时，使用以上完整 loopNodeAttemptId。重试后的身份以此块为准，不使用历史会话中的 Attempt ID。`;
  const withProtocol = assignment.checklistMcp
    ? `${prompt}\n\n${RUNTIME_CHECKLIST_PROTOCOL_PROMPT}`
    : prompt;
  const withPageAnswer = assignment.resumedPageAnswer === undefined
    ? withProtocol
    : `${withProtocol}\n\n${formatResumedPageAnswerBlock(assignment.resumedPageAnswer)}`;
  const withDecision = assignment.interventionDecision === undefined
    ? withPageAnswer
    : `${withPageAnswer}\n\n${formatInterventionDecisionBlock(assignment.interventionDecision)}`;
  return withWorkerCommunicationLanguage(withDecision, assignment.inputSnapshot);
}

async function loadPinnedStagePackage(input: {
  cwd: string;
  stageRef: NonNullable<LinuxWorkerAssignment["stageRef"]>;
  node: unknown;
  runGraphSnapshot?: unknown;
}): Promise<{ stage: ProjectLoopStageContract; resources: ResolvedStageResources }> {
  const readText = async (path: string): Promise<string | null> => {
    try { return await readFile(join(input.cwd, path), "utf8"); } catch (error) {
      if (error && typeof error === "object" && Reflect.get(error, "code") === "ENOENT") return null;
      throw error;
    }
  };
  const readJson = async (path: string): Promise<unknown> => {
    const text = await readText(path);
    if (text === null) throw workerError("stage_package_missing", "Pinned Stage Package file is missing: " + path);
    try { return JSON.parse(text); } catch { throw workerError("stage_package_invalid", "Pinned Stage Package metadata is invalid: " + path); }
  };
  const manifest = projectLoopManifestV2Schema.safeParse(await readJson(".humanthread/structure/manifest.json"));
  if (!manifest.success) throw workerError("stage_package_invalid", "Worker Stage Package manifest is missing or invalid");
  const loops = manifest.data.publishedLoops.filter((loop) => loop.loopDefinitionId === input.stageRef.loopDefinitionId);
  if (loops.length !== 1) throw workerError("stage_package_version_mismatch", "Pinned Loop definition is missing or ambiguous in the Stage Package manifest");
  const versions = loops[0]!.publishedVersions.filter((version) => version.loopVersionId === input.stageRef.loopVersionId);
  if (versions.length !== 1) throw workerError("stage_package_version_mismatch", "Pinned Loop version is not present in the Stage Package manifest");
  const graphNodes = versions[0]!.graph.nodes.filter((node) => node.nodeId === input.stageRef.nodeId || node.key === input.stageRef.nodeId);
  if (graphNodes.length !== 1 || graphNodes[0]!.type !== "agent_action") {
    throw workerError("stage_package_node_mismatch", "Pinned Stage node is missing, ambiguous, or not an agent action");
  }
  const assignmentNode = record(input.node);
  if (stableNodeId(graphNodes[0]!) !== input.stageRef.subloopId
    || !assignmentNode || assignmentNode.type !== "agent_action"
    || assignmentNode.key !== graphNodes[0]!.key
    || (assignmentNode.nodeId ?? assignmentNode.key) !== input.stageRef.subloopId) {
    throw workerError("stage_package_node_mismatch", "Assignment, manifest node and Stage Package identities disagree");
  }
  if (input.runGraphSnapshot !== null && input.runGraphSnapshot !== undefined) {
    const v2 = runGraphSnapshotV2Schema.safeParse(input.runGraphSnapshot);
    const v1 = runGraphSnapshotSchema.safeParse(input.runGraphSnapshot);
    const snapshot = v2.success ? v2.data : v1.success ? v1.data : null;
    const versions = snapshot?.loopVersions.filter((version) => version.loopVersionId === input.stageRef.loopVersionId && version.loopDefinitionId === input.stageRef.loopDefinitionId);
    const nodes = versions?.length === 1 ? versions[0]!.graph.nodes.filter((node) => node.key === assignmentNode.key) : [];
    if (nodes.length !== 1 || stableNodeId(nodes[0]!) !== input.stageRef.subloopId || nodes[0]!.type !== "agent_action") {
      throw workerError("stage_package_node_mismatch", "Stage Package does not match the frozen Run graph");
    }
  }
  const lock = projectLoopLockV2Schema.safeParse(await readJson(".humanthread/structure/lock.json"));
  if (!lock.success) throw workerError("stage_package_invalid", "Worker Stage Package lockfile is missing or invalid");
  const entries = Object.values(lock.data.subloops).filter((entry) => (
    entry.stableId === input.stageRef.subloopId
    && entry.parentLoopId === input.stageRef.loopDefinitionId
  ));
  if (entries.length !== 1) throw workerError("stage_package_identity_ambiguous", "Pinned Stage Package identity is missing or ambiguous in the lockfile");
  let stage: ProjectLoopStageContract;
  try {
    stage = await readProjectLoopStageContract({ entry: entries[0]!, readText });
  } catch (error) {
    throw workerError(
      error && typeof error === "object" && typeof Reflect.get(error, "code") === "string" ? String(Reflect.get(error, "code")) : "stage_package_invalid",
      error instanceof Error ? error.message : "Pinned Stage Package is invalid",
    );
  }
  if (!stage.configured || stage.loopId !== input.stageRef.loopDefinitionId || stage.subloopId !== input.stageRef.subloopId) {
    throw workerError("stage_package_identity_mismatch", "Resolved Stage Package does not match the pinned Loop and node identity");
  }
  const exec = stage.agents.execRuns.find((candidate) => candidate.role === "primary");
  if (!exec) throw workerError("stage_package_exec_missing", "Pinned Stage Package has no primary execution");
  let resources: ResolvedStageResources;
  try {
    resources = await resolveStageResources({
      stage,
      execId: exec.execId,
      readText,
      listTree: async (path) => {
        const walk = async (directory: string): Promise<string[]> => {
          let entries;
          try { entries = await readdir(join(input.cwd, directory), { withFileTypes: true }); } catch (error) {
            if (error && typeof error === "object" && Reflect.get(error, "code") === "ENOENT") return [];
            throw error;
          }
          const paths: string[] = [];
          for (const entry of entries) {
            const child = directory + "/" + entry.name;
            if (entry.isDirectory()) paths.push(...await walk(child));
            else if (entry.isFile()) paths.push(child);
          }
          return paths;
        };
        return walk(path);
      },
    });
  } catch (error) {
    throw workerError(
      error && typeof error === "object" && typeof Reflect.get(error, "code") === "string" ? String(Reflect.get(error, "code")) : "stage_package_resource_invalid",
      error instanceof Error ? error.message : "Pinned Stage Package resources are invalid",
    );
  }
  return { stage, resources };
}

function stageExecutionPrompt(assignment: LinuxWorkerAssignment, stagePackage: { stage: ProjectLoopStageContract; resources: ResolvedStageResources }): string {
  const { stage: contract, resources } = stagePackage;
  const stage = [
    `Stage Package business goal: ${contract.businessGoal}`,
    "",
    resources.prompt,
    `Stage checklist: ${JSON.stringify(contract.checklist)}`,
    `Stage quality gate: ${JSON.stringify(contract.qualityGate)}`,
    `Required output JSON Schema: ${JSON.stringify(contract.outputSchema)}`,
    "Return one structured JSON Stage result. Only status SUCCESS completes the Stage.",
  ];
  for (const [label, entries] of [
    ["Rules", resources.rules],
    ["Resources", resources.resources],
    ["Schemas", resources.schemas],
    ["Templates", resources.templates],
    ["Skills", resources.skills.map(({ path, content }) => ({ path, content }))],
  ] as const) {
    if (entries.length === 0) continue;
    stage.push("", `## ${label}`);
    for (const entry of entries) stage.push("", `### ${entry.path}`, entry.content);
  }
  return withWorkerCommunicationLanguage(`${executionPrompt(assignment)}\n\n${stage.join("\n")}`, assignment.inputSnapshot);
}

/**
 * Renders the human's intervention resolution into the stage prompt. The
 * decision is authoritative: the model must build on it rather than re-open the
 * same question, which the platform would otherwise record as another blocked
 * Attempt.
 */
export function formatInterventionDecisionBlock(decision: InterventionDecisionHandoff): string {
  const actionLabel = decision.action === "resume_checkpoint"
    ? "补齐依赖并恢复执行"
    : "修正范围并回流到上游节点";
  return [
    "## 人工介入已处理（本次重跑继承）",
    "",
    "上一次执行停在这里等待人工决策，人已经提交了处理结果。",
    "该决定已经作出：请直接以此决定作为输入继续执行，不得重复询问，",
    "不得为同一个问题再次请求人工介入。",
    "",
    `- 交互 ID：${decision.interactionId}`,
    `- 处理动作：${actionLabel}`,
    `- 处理时间：${decision.decidedAt}`,
    "",
    "人的处理说明：",
    "",
    decision.reason.trim().length > 0 ? decision.reason : "（处理人未填写补充说明）",
    "",
    "若确实出现新的、与该决定无关的阻塞，可以提出新的问题；但同一个问题不得再问。",
  ].join("\n");
}

/**
 * Renders the handed-over answer into the stage prompt. The answer has to be
 * readable without calling any MCP tool: a model that ends its turn without a
 * tool call would otherwise re-open a decision the human already made.
 */
export function formatResumedPageAnswerBlock(answer: ResumedPageAnswer): string {
  return [
    "## 已由人提交的决定（本次重跑继承）",
    "",
    "上一次执行在等待人工页面确认时失去进程，但人已经提交了答案。",
    "该决定已经作出：请直接以此答案作为输入继续执行，不得重复询问、",
    "不得为同一个决定再次打开页面。",
    "",
    `- 交互 ID：${answer.interactionId}`,
    `- 提交 ID：${answer.submissionId}`,
    `- 提交时间：${answer.submittedAt}`,
    "",
    "答案正文：",
    "",
    answer.body.trim().length > 0 ? answer.body : "（提交者未填写补充说明）",
    "",
    "结构化答案：",
    "",
    "```json",
    JSON.stringify(answer.answers, null, 2),
    "```",
    "",
    "若确实出现新的、与该决定无关的阻塞，可以提出新的问题；但同一个决定不得再问。",
  ].join("\n");
}

function isWorkerValidationAssignment(value: LinuxWorkerAssignment | WorkerValidationAssignment): value is WorkerValidationAssignment {
  return "kind" in value && value.kind === "worker_validation" && value.sideEffect === false;
}

function liveSessionRuntimeSnapshot(capabilities: Record<string, unknown>): {
  endpoint: string;
  apiKey: string;
  model: string;
  reasoningEffort: string;
} | null {
  const candidate = record(capabilities.humanthreadDirectSessionRuntime);
  if (
    !candidate
    || typeof candidate.endpoint !== "string"
    || typeof candidate.apiKey !== "string"
    || typeof candidate.model !== "string"
    || typeof candidate.reasoningEffort !== "string"
  ) return null;
  return {
    endpoint: candidate.endpoint,
    apiKey: candidate.apiKey,
    model: candidate.model,
    reasoningEffort: candidate.reasoningEffort,
  };
}

/**
 * Waits between transient turn retries. Only the retry path calls this, and a
 * zero delay (rate-limit tests, disabled backoff) must not spin the loop.
 */
function sleep(ms: number): Promise<void> {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function requiredString(value: unknown, maximum: number): string | null {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maximum ? value : null;
}

function isStrictModelEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:")
      && url.username === ""
      && url.password === ""
      && url.search === ""
      && url.hash === "";
  } catch {
    return false;
  }
}

function parseExecutionSnapshot(value: unknown): WorkerExecutionSnapshot | null {
  const snapshot = record(value);
  const repository = record(snapshot?.repository);
  const rawTaskGit = record(repository?.taskGit);
  const taskGit = rawTaskGit === null ? undefined : {
    taskId: requiredString(rawTaskGit.taskId, 128),
    shortId: requiredString(rawTaskGit.shortId, 40),
    baseBranch: requiredString(rawTaskGit.baseBranch, 191),
  };
  const branchPolicy = record(repository?.branchPolicy);
  const model = record(snapshot?.model);
  const plugin = parseRecordedPlugin(snapshot?.plugin);
  const workerPoolId = requiredString(snapshot?.workerPoolId, 32);
  const workerInstanceId = requiredString(snapshot?.workerInstanceId, 191);
  const repositoryUrl = repository === null ? null : requiredString(repository.url, 1_024);
  const branch = repository === null ? null : requiredString(repository.branch, 191);
  const rawAllowedBranches = repository === null || !Array.isArray(branchPolicy?.allowedBranches) ? [] : branchPolicy.allowedBranches;
  const allowedBranches = rawAllowedBranches.filter((entry): entry is string => requiredString(entry, 191) !== null);
  const rawSync = record(repository?.sync);
  const syncBranch = requiredString(rawSync?.branch, 191);
  const syncValid = rawSync === null || (rawSync.version === 1
    && rawSync.remote === "origin"
    && rawSync.policy === "merge_source"
    && syncBranch !== null
    && isValidWorkerBranchName(syncBranch)
    && allowedBranches.some((pattern) => matchesWorkerBranchPattern(syncBranch, pattern)));
  const sync = rawSync === null || !syncValid
    ? null
    : { version: 1 as const, remote: "origin" as const, policy: "merge_source" as const, branch: syncBranch! };
  const endpoint = requiredString(model?.endpoint, 1_024);
  const modelId = requiredString(model?.model, 191);
  const siteId = requiredString(model?.siteId, 32);
  const apiKeyReference = requiredString(model?.apiKeyReference, 32);
  const reasoningEffort = model?.reasoningEffort;
  const resourcePolicyVersion = requiredString(snapshot?.resourcePolicyVersion, 71);
  const resources = record(snapshot?.resources);
  const repositoryValid = repository !== null
    && Boolean(repositoryUrl)
    && Boolean(branch)
    && rawAllowedBranches.length === allowedBranches.length
    && allowedBranches.every(isWorkerBranchPattern)
    && isValidWorkerBranchName(branch!)
    && (taskGit === undefined || Boolean(
      taskGit.taskId
      && taskGit.shortId
      && taskGit.baseBranch
      && taskGit.shortId === taskGit.shortId.trim()
      && /^[A-Z][A-Z0-9]{1,31}\d+$/u.test(taskGit.shortId)
      && taskGit.baseBranch === "main"
      && branch === `task/${taskGit.shortId}`,
    ))
    && allowedBranches.some((pattern) => matchesWorkerBranchPattern(branch!, pattern));
  const pluginSnapshotValid = plugin !== null
    && model === null
    && ["none", "allowlisted", "internet"].includes(String(plugin.networkPolicy))
    && record(snapshot?.deliveryPolicy)?.requireGitDelivery === false;
  // 智能团队工序既不读写仓库、也不加载插件：显式声明无仓库交付即可，
  // 不能要求它伪装成插件快照。
  const repositorylessTeamValid = repository === null
    && plugin === null
    && record(snapshot?.deliveryPolicy)?.requireGitDelivery === false;
  if (
    snapshot?.version !== 1
    || !workerPoolId
    || resourcePolicyVersion === null
    || !/^sha256:[a-f0-9]{64}$/u.test(resourcePolicyVersion)
    || (repository !== null && !repositoryValid)
    || (repository === null && !pluginSnapshotValid && !repositorylessTeamValid)
    || !syncValid
    || (model?.provider !== undefined && model?.provider !== null && !isAgentProvider(model.provider))
    || (model !== null && (!endpoint || !modelId || !siteId || !apiKeyReference))
    || (endpoint !== null && !isStrictModelEndpoint(endpoint))
    || typeof resources?.gpu !== "boolean" || typeof resources?.unityBuild !== "boolean"
    || typeof record(snapshot?.deliveryPolicy)?.requireGitDelivery !== "boolean"
    || (model !== null && !["low", "medium", "high", "xhigh", "max", "ultra"].includes(String(reasoningEffort)))
    || (snapshot?.plugin !== undefined && plugin === null)
    || !Array.isArray(snapshot?.grants) || record(snapshot?.logPolicy)?.redactCredentials !== true
  ) return null;
  return {
    version: 1,
    workerPoolId,
    resourcePolicyVersion: resourcePolicyVersion as `sha256:${string}`,
    ...(workerInstanceId === null ? {} : { workerInstanceId }),
    ...(repository === null ? {} : { repository: {
      url: repositoryUrl!,
      branch: branch!,
      ...(taskGit === undefined ? {} : { taskGit: taskGit as { taskId: string; shortId: string; baseBranch: string } }),
      ...(sync === null ? {} : { sync }),
      branchPolicy: { allowedBranches },
    } }),
    ...(model === null ? {} : {
      model: {
        provider: normalizeAgentProvider(model?.provider),
        siteId: siteId!,
        endpoint: endpoint!,
        apiKeyReference: apiKeyReference!,
        model: modelId!,
        reasoningEffort: reasoningEffort as NonNullable<WorkerExecutionSnapshot["model"]>["reasoningEffort"],
      },
    }),
    ...(plugin === null ? {} : { plugin }),
    resources: { gpu: resources.gpu as boolean, unityBuild: resources.unityBuild as boolean },
    deliveryPolicy: { requireGitDelivery: record(snapshot?.deliveryPolicy)?.requireGitDelivery as boolean },
    grants: snapshot.grants,
    logPolicy: { redactCredentials: true },
  };
}

export function parseRecordedPlugin(value: unknown): NonNullable<WorkerExecutionSnapshot["plugin"]> | null {
  if (value === undefined) return null;
  const plugin = record(value);
  const packageRecord = record(plugin?.package);
  const textFields = {
    installationId: requiredString(plugin?.installationId, 32),
    installationVersionId: requiredString(plugin?.installationVersionId, 32),
    packageVersionId: requiredString(plugin?.packageVersionId, 32),
    packageId: requiredString(plugin?.packageId, 191),
    version: requiredString(plugin?.version, 128),
    digest: requiredString(plugin?.digest, 71),
    publisherId: requiredString(plugin?.publisherId, 128),
    nodeType: requiredString(plugin?.nodeType, 191),
    entry: requiredString(plugin?.entry, 1_024),
    projectGrantId: requiredString(plugin?.projectGrantId, 32),
    objectKey: requiredString(packageRecord?.objectKey, 1_024),
    archiveSha256: requiredString(packageRecord?.archiveSha256, 64),
    provider: requiredString(packageRecord?.provider, 16),
    scanStatus: requiredString(packageRecord?.scanStatus, 32),
    expiresAt: requiredString(packageRecord?.expiresAt, 64),
  };
  const idPattern = /^[a-f0-9]{32}$/u;
  const networkPolicy = Object.hasOwn(plugin ?? {}, "networkPolicy")
    ? plugin?.networkPolicy
    : "none";
  const credentialScopes = plugin?.credentialScopes;
  const relativePath = textFields.entry !== null
    && !textFields.entry.startsWith("/")
    && !textFields.entry.includes("\\")
    && !/^[a-z]:/iu.test(textFields.entry)
    && textFields.entry.split("/").every((part) => part !== "" && part !== "." && part !== "..");
  if (
    !idPattern.test(textFields.installationId ?? "")
    || !idPattern.test(textFields.installationVersionId ?? "")
    || !idPattern.test(textFields.packageVersionId ?? "")
    || !idPattern.test(textFields.projectGrantId ?? "")
    || !/^sha256:[a-f0-9]{64}$/u.test(textFields.digest ?? "")
    || !textFields.packageId
    || !textFields.version
    || !textFields.publisherId
    || !textFields.nodeType
    || !relativePath
    || !textFields.objectKey
    || textFields.objectKey.startsWith("/")
    || textFields.objectKey.includes("..")
    || !Number.isInteger(packageRecord?.sizeBytes)
    || Number(packageRecord?.sizeBytes) < 1
    || Number(packageRecord?.sizeBytes) > 256 * 1024 * 1024
    || !/^[a-f0-9]{64}$/u.test(textFields.archiveSha256 ?? "")
    || !["local", "oss", "s3"].includes(textFields.provider ?? "")
    || !["passed", "pending_scan"].includes(textFields.scanStatus ?? "")
    || !textFields.expiresAt
    || Number.isNaN(Date.parse(textFields.expiresAt))
    || !["none", "allowlisted", "internet"].includes(String(networkPolicy))
    || !Array.isArray(plugin?.permissions)
    || plugin.permissions.length > 64
    || plugin.permissions.some((permission) => requiredString(permission, 128) === null)
    || new Set(plugin.permissions).size !== plugin.permissions.length
    || !Array.isArray(credentialScopes)
    || credentialScopes.length > 32
    || credentialScopes.some((scope) => {
      const candidate = record(scope);
      const name = requiredString(candidate?.name, 191);
      return name === null
        || !/^[A-Z_][A-Z0-9_]{0,190}$/u.test(name)
        || requiredString(candidate?.purpose, 16) === null
        || !["database", "git", "license", "mcp", "other"].includes(String(candidate?.purpose))
        || Object.keys(candidate ?? {}).some((key) => key !== "name" && key !== "purpose");
    })
    || new Set(credentialScopes.map((scope) => record(scope)?.name)).size !== credentialScopes.length
    || plugin.permissions.includes("credential.use") !== (credentialScopes.length > 0)
  ) return null;
  // 策略端点：这是真正执行期读取的路径，缺了它 remote_connector 永远无法调用外部 API。
  const provisionedBaseUrl = typeof plugin?.provisionedBaseUrl === "string" && plugin.provisionedBaseUrl.length > 0
    ? plugin.provisionedBaseUrl
    : undefined;
  return {
    installationId: textFields.installationId!,
    installationVersionId: textFields.installationVersionId!,
    packageVersionId: textFields.packageVersionId!,
    packageId: textFields.packageId!,
    version: textFields.version!,
    digest: textFields.digest!,
    publisherId: textFields.publisherId!,
    nodeType: textFields.nodeType!,
    entry: textFields.entry!,
    permissions: plugin.permissions as string[],
    credentialScopes: credentialScopes.map((scope) => {
      const candidate = record(scope)!;
      return {
        name: String(candidate.name),
        purpose: String(candidate.purpose) as "database" | "git" | "license" | "mcp" | "other",
      };
    }),
    projectGrantId: textFields.projectGrantId!,
    networkPolicy: networkPolicy as "none" | "allowlisted" | "internet",
    ...(provisionedBaseUrl === undefined ? {} : { provisionedBaseUrl }),
    // 策略下发的 remote_connector 端点：不带上就会在执行期丢成
    // endpoint_not_provisioned，导致插件永远无法调用外部 API。
    package: {
      objectKey: textFields.objectKey!,
      sizeBytes: Number(packageRecord!.sizeBytes),
      archiveSha256: textFields.archiveSha256!,
      provider: textFields.provider as "local" | "oss" | "s3",
      scanStatus: textFields.scanStatus as "passed" | "pending_scan",
      expiresAt: textFields.expiresAt!,
    },
  };
}

function extractId(value: unknown, key: string): string | null {
  const direct = record(value)?.[key];
  if (typeof direct === "string" && direct.trim()) return direct;
  const nested = record(value)?.[key.slice(0, -2)];
  return typeof record(nested)?.id === "string" ? String(record(nested)?.id) : null;
}

function assignmentEvent(
  assignment: LinuxWorkerAssignment,
  sequence: number,
  eventType: string,
  payloadSummary: unknown,
  now: () => Date,
  secrets: readonly string[] = [],
): WorkerLifecycleEvent {
  return {
    agentRunId: assignment.agentRunId,
    loopRunId: assignment.loopRunId,
    loopNodeRunId: assignment.loopNodeRunId,
    loopNodeAttemptId: assignment.loopNodeAttemptId,
    attemptNo: assignment.attemptNo,
    leaseGeneration: assignment.leaseGeneration,
    sequence,
    eventType,
    occurredAt: now().toISOString(),
    payloadSummary: redactWorkerPayload(payloadSummary, "", 0, secrets),
  };
}

function failureResult(assignment: LinuxWorkerAssignment, error: unknown, now: () => Date, secrets: readonly string[] = []): WorkerResult {
  const code = error && typeof error === "object" && typeof Reflect.get(error, "code") === "string"
    ? String(Reflect.get(error, "code"))
    : "worker_execution_failed";
  const rawMessage = error instanceof Error ? error.message : "Linux Worker execution failed";
  const summary = String(redactWorkerPayload(rawMessage, "", 0, secrets)).slice(0, 4_000);
  // A stage that declares NEEDS_CLARIFICATION/TIMEOUT itself must keep that
  // status. Collapsing every stage-declared failure into FAILED hides the fact
  // that the platform must ask a human instead of retrying the same input.
  const declared = error && typeof error === "object"
    ? Reflect.get(error, "stageFailure") as DeclaredStageFailure | undefined
    : undefined;
  const status: NonNullable<LoopFailureEnvelope["status"]> = declared && typeof declared.status === "string"
    ? declared.status
    : "FAILED";
  const providerDiagnostic = providerDiagnosticPayload(error, secrets);
  const retryAfterMs = providerRetryAfterMs(providerDiagnosticOf(error));
  return {
    agentRunId: assignment.agentRunId,
    loopRunId: assignment.loopRunId,
    loopNodeRunId: assignment.loopNodeRunId,
    loopNodeAttemptId: assignment.loopNodeAttemptId,
    attemptNo: assignment.attemptNo,
    leaseGeneration: assignment.leaseGeneration,
    result: {
      outcome: "failure",
      // Keep a compact, structured diagnostic in output as well as the
      // failure envelope. The database stores output as the node error field,
      // so this is what the Web run viewer can display when the turn fails
      // before an app-server result exists.
      output: {
        errorCode: code,
        message: summary,
        ...(providerDiagnostic === undefined ? {} : { providerDiagnostic }),
      },
      artifactRefs: [],
      effectReceipts: [],
      failure: {
        status,
        code,
        summary,
        ...(declared?.suggestedRoute ? { suggestedRoute: declared.suggestedRoute } : {}),
        ...(status === "NEEDS_CLARIFICATION" || status === "TIMEOUT"
          ? {
            categoryHint: status === "NEEDS_CLARIFICATION" ? "requirement_unclear" as const : "transient_technical" as const,
            retryHint: {
              // A timeout is retryable, but a vague timeout is not: the
              // platform still decides using its own retry budget.
              recommended: status === "TIMEOUT",
              reason: status === "NEEDS_CLARIFICATION"
                ? "The stage requires human clarification before it can produce output."
                : "The stage reported a timeout; retry only through the platform retry budget.",
            },
          }
          : status === "FAILED" && TRANSIENT_FAILURE_CODES.has(code)
          ? {
            // The provider was rate limiting or unavailable for the whole
            // Worker-side retry budget. The work itself never became invalid,
            // so the platform must see a transient cause rather than an
            // unknown failure it can only answer with a human intervention.
            categoryHint: "transient_technical" as const,
            retryHint: {
              recommended: true,
              reason: "Provider was temporarily rate limiting or unavailable after the Worker auto-continue budget.",
              ...(retryAfterMs === null ? {} : { retryAfterMs }),
            },
          }
          : {}),
        evidence: [],
        occurredAt: now().toISOString(),
      },
    },
  };
}

function pluginWorkerResult(
  assignment: LinuxWorkerAssignment,
  execution: PluginRunOutcome,
  secrets: readonly string[],
): WorkerResult {
  const result = execution.result;
  const wait = result.status === "waiting" ? result.wait : undefined;
  if (result.status === "waiting" && wait) {
    return {
      agentRunId: assignment.agentRunId,
      loopRunId: assignment.loopRunId,
      loopNodeRunId: assignment.loopNodeRunId,
      loopNodeAttemptId: assignment.loopNodeAttemptId,
      attemptNo: assignment.attemptNo,
      leaseGeneration: assignment.leaseGeneration,
      result: {
        outcome: "success",
        output: redactWorkerPayload({
          pluginWait: {
            resumeToken: wait.resumeToken,
            reason: wait.reason,
            wakeAt: wait.wakeAt,
            state: result.output ?? null,
          },
        }, "", 0, secrets),
        artifactRefs: (result.artifacts ?? []).map((artifact) => artifact.storageRef),
        effectReceipts: result.effectReceipts ?? [],
      },
    };
  }
  if (result.status === "failed" || result.status === "cancelled" || result.status === "waiting") {
    const failure = result.failure;
    const failureCode = result.status === "waiting"
      ? "plugin_waiting"
      : failure?.code ?? (result.status === "cancelled" ? "plugin_cancelled" : "plugin_execution_failed");
    const failureSummary = result.status === "waiting"
      ? "Plugin requested a wait and did not complete the node"
      : failure?.message ?? (result.status === "cancelled" ? "Plugin execution was cancelled" : "Plugin execution failed");
    return {
      agentRunId: assignment.agentRunId,
      loopRunId: assignment.loopRunId,
      loopNodeRunId: assignment.loopNodeRunId,
      loopNodeAttemptId: assignment.loopNodeAttemptId,
      attemptNo: assignment.attemptNo,
      leaseGeneration: assignment.leaseGeneration,
      result: {
        outcome: "failure",
        output: redactWorkerPayload({
          status: result.status,
          output: result.output ?? null,
          usage: result.usage ?? null,
        }, "", 0, secrets),
        artifactRefs: (result.artifacts ?? []).map((artifact) => artifact.storageRef),
        effectReceipts: result.effectReceipts ?? [],
        failure: {
          status: "FAILED",
          code: failureCode,
          summary: String(redactWorkerPayload(failureSummary, "", 0, secrets)).slice(0, 4_000),
          evidence: failure?.evidenceRef === undefined ? [] : [{ ref: failure.evidenceRef }],
          occurredAt: new Date().toISOString(),
        },
      },
    };
  }
  return {
    agentRunId: assignment.agentRunId,
    loopRunId: assignment.loopRunId,
    loopNodeRunId: assignment.loopNodeRunId,
    loopNodeAttemptId: assignment.loopNodeAttemptId,
    attemptNo: assignment.attemptNo,
    leaseGeneration: assignment.leaseGeneration,
    result: {
      outcome: "success",
      output: redactWorkerPayload({
        plugin: {
          status: result.status,
          ...(result.outcome === undefined ? {} : { outcome: result.outcome }),
          output: redactWorkerPayload(result.output ?? null, "", 0, secrets),
          usage: result.usage ?? null,
          logs: redactWorkerPayload(result.logs ?? [], "", 0, secrets),
        },
        durationMs: execution.durationMs,
      }, "", 0, secrets),
      artifactRefs: (result.artifacts ?? []).map((artifact) => artifact.storageRef),
      effectReceipts: result.effectReceipts ?? [],
    },
  };
}

function pluginPackageError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function assertJsonSchema(schema: unknown, value: unknown, code: string): void {
  const validation = validatePluginJsonSchema(schema, value);
  if (!validation.ok) throw pluginPackageError(code, validation.errors.join("; ").slice(0, 4_000));
}

function createFrozenPluginExecutor(input: {
  api: WorkerApi;
  session: WorkerSession;
  assignment: LinuxWorkerAssignment;
  stateDirectory: string;
  /** 网关已签发的执行凭据（按名称）。remote_connector 只取插件声明的那一个。 */
  grantedCredentials?: Record<string, string>;
}): PluginRuntimeExecutor {
  return async ({ plugin, input: pluginInput, config: pluginConfig, resume, signal }) => {
    const cacheRoot = resolve(input.stateDirectory, "plugin-packages");
    const pluginRoot = resolve(cacheRoot, plugin.package.archiveSha256);
    const releaseLock = await acquirePluginPackageLock(cacheRoot, plugin.package.archiveSha256, signal);
    try {
    const cached = await inspectCachedPluginPackage(pluginRoot, plugin);
    if (!cached) {
        if (typeof input.api.downloadPluginPackage !== "function") {
          throw Object.assign(
            new Error(`Plugin package download is not configured for assignment ${input.assignment.agentRunId}`),
            { code: "executor_not_configured" },
          );
        }
        await installVerifiedPluginPackage({ api: input.api, session: input.session, assignment: input.assignment,
          plugin, cacheRoot, pluginRoot, ...(signal === undefined ? {} : { signal }) });
    }
      const manifestPath = resolve(pluginRoot, "package", "humanthread-plugin.json");
      const manifest = pluginManifestSchema.parse(JSON.parse(await readFile(manifestPath, "utf8")));
      // remote_connector 与 worker_process 是两种合法形态：
      // 前者不加载本地代码，只按清单声明的 baseUrl 发起 HTTPS 调用。
      const runtimeKind = manifest.runtime.kind;
      if (manifest.integrity.digest !== plugin.digest || manifest.packageId !== plugin.packageId
        || manifest.version !== plugin.version
        || (runtimeKind !== "worker_process" && runtimeKind !== "remote_connector")) {
        throw pluginPackageError("plugin_archive_mismatch", "Plugin archive identity does not match the frozen claim");
      }
      if (runtimeKind === "remote_connector") {
        const remoteNode = manifest.nodes.find((candidate) => candidate.nodeType === plugin.nodeType);
        if (!remoteNode) {
          throw pluginPackageError("plugin_archive_mismatch", "Remote connector manifest is missing the frozen node type");
        }
        // 端点由公司策略下发（manifest 不允许声明 baseUrl，防止插件窃取数据）。
        const endpoint = resolveRemoteConnectorEndpoint({
          provisionedBaseUrl: plugin.provisionedBaseUrl,
          networkPolicy: remoteNode.resourceRequirements.network ?? "allowlisted",
        });
        if (!endpoint.ok) throw pluginPackageError(endpoint.code, endpoint.message);
        // 资源声明同样要在执行前校验：夸张声明会挤占真正需要资源的任务。
        const resources = assertRemoteConnectorResources({
          ...(remoteNode.resourceRequirements.gpu === undefined ? {} : { gpu: remoteNode.resourceRequirements.gpu }),
          ...(remoteNode.resourceRequirements.memoryMb === undefined ? {} : { memoryMb: remoteNode.resourceRequirements.memoryMb }),
          ...(remoteNode.resourceRequirements.diskMb === undefined ? {} : { diskMb: remoteNode.resourceRequirements.diskMb }),
          network: remoteNode.resourceRequirements.network ?? "allowlisted",
        });
        if (!resources.ok) throw pluginPackageError("plugin_resource_unexpected", resources.reason);
        // 权限必须在执行前强制校验，不能只是清单里的声明。
        const permission = assertRemoteConnectorPermission({
          permissions: remoteNode.permissions,
          network: remoteNode.resourceRequirements.network ?? "allowlisted",
        });
        if (!permission.ok) throw pluginPackageError("plugin_permission_denied", permission.reason);
        const remote = await runRemoteConnector({
          spec: {
            packageId: manifest.packageId,
            version: manifest.version,
            digest: manifest.integrity.digest,
            nodeType: plugin.nodeType,
            baseUrl: endpoint.baseUrl,
            timeoutMs: remoteNode.resourceRequirements.timeoutMs,
            networkPolicy: remoteNode.resourceRequirements.network ?? "allowlisted",
          },
          input: pluginInput,
          // 凭据只能来自网关按插件声明的 credentialScopes 签发的执行凭据。
          // 绝不能用 executionCredentials.apiKey——那是模型调用密钥，
          // 发给第三方端点等于泄漏模型密钥。
          credential: resolveRemoteConnectorCredential({
            scopes: manifest.credentialScopes ?? [],
            granted: input.grantedCredentials ?? {},
          }),
          traceId: `${input.assignment.agentRunId}:${plugin.nodeType}`,
          fetchImpl: fetch,
        });
        const remoteStartedAt = Date.now();
        if (!remote.ok) throw pluginPackageError(remote.code, remote.message);
        // 与 worker_process 保持同一种返回结构，上层无需区分执行形态。
        return {
          result: { status: "completed", output: remote.output ?? null, artifacts: [] },
          events: [{ sequence: 1, eventType: "plugin.remote_connector.completed", payload: { nodeType: plugin.nodeType } }],
          stdoutBytes: 0,
          stderrTail: "",
          durationMs: Date.now() - remoteStartedAt,
        };
      }
      const node = manifest.nodes.find((candidate) => candidate.nodeType === plugin.nodeType && candidate.executionTarget === "worker");
      if (!node) throw pluginPackageError("plugin_archive_mismatch", "Plugin archive does not declare the frozen node type");
      const packageRoot = resolve(pluginRoot, "package");
      const outputSchema = JSON.parse(await readFile(resolve(packageRoot, ...node.outputSchema.path.split("/")), "utf8"));
      const inputSchema = JSON.parse(await readFile(resolve(packageRoot, ...node.inputSchema.path.split("/")), "utf8"));
      const configSchema = JSON.parse(await readFile(resolve(packageRoot, ...node.configSchema.path.split("/")), "utf8"));
      assertJsonSchema(inputSchema, pluginInput, "plugin_input_invalid");
      assertJsonSchema(configSchema, pluginConfig, "plugin_config_invalid");
      const inputHash = createHash("sha256").update(JSON.stringify(pluginInput ?? null)).digest("hex");
      const configHash = createHash("sha256").update(JSON.stringify(pluginConfig ?? null)).digest("hex");
      const deadlineAt = new Date(Date.now() + node.resourceRequirements.timeoutMs).toISOString();
      return runPluginProcess({
        pluginRoot: packageRoot,
        entry: manifest.runtime.entry,
        request: {
          protocolVersion: 1,
          requestId: `${input.assignment.loopNodeAttemptId}:${inputHash.slice(0, 16)}`,
          attemptId: input.assignment.loopNodeAttemptId,
          deadlineAt,
          traceId: `${input.assignment.agentRunId}:${input.assignment.loopNodeAttemptId}:${configHash.slice(0, 16)}`,
          packageId: manifest.packageId,
          version: manifest.version,
          digest: manifest.integrity.digest,
          nodeType: node.nodeType,
          projectGrantId: plugin.projectGrantId,
          input: pluginInput,
          config: pluginConfig,
          ...(resume === undefined ? {} : { resume: pluginExecutionResumeSchema.parse(resume) }),
        },
        outputSchema,
        timeoutMs: node.resourceRequirements.timeoutMs,
        ...(signal === undefined ? {} : { signal }),
        environment: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          TMPDIR: process.env.TMPDIR,
          LANG: process.env.LANG,
          LC_ALL: process.env.LC_ALL,
        },
      });
    } finally {
      releaseLock();
    }
  };
}

async function installVerifiedPluginPackage(input: {
  api: WorkerApi;
  session: WorkerSession;
  assignment: LinuxWorkerAssignment;
  plugin: NonNullable<WorkerExecutionSnapshot["plugin"]>;
  cacheRoot: string;
  pluginRoot: string;
  signal?: AbortSignal;
}): Promise<void> {
  const archive = await input.api.downloadPluginPackage!(input.session, {
    agentRunId: input.assignment.agentRunId,
    packageVersionId: input.plugin.packageVersionId,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  if (archive.byteLength !== input.plugin.package.sizeBytes) {
    throw pluginPackageError("plugin_archive_mismatch", "Plugin archive size does not match the frozen claim");
  }
  const sha256 = createHash("sha256").update(archive).digest("hex");
  if (sha256 !== input.plugin.package.archiveSha256) {
    throw pluginPackageError("plugin_archive_mismatch", "Plugin archive digest does not match the frozen claim");
  }
  await mkdir(input.cacheRoot, { recursive: true, mode: 0o700 });
  const obsolete = await mkdtemp(resolve(input.cacheRoot, ".staging-obsolete-"));
  await rename(input.pluginRoot, obsolete).catch(() => undefined);
  await removePluginPackage(obsolete);
  const staging = await mkdtemp(resolve(input.cacheRoot, ".staging-"));
  try {
    const archivePath = resolve(staging, `${input.plugin.package.archiveSha256}.htplugin`);
    const packagePath = resolve(staging, "package");
    await writeFile(archivePath, archive, { mode: 0o600, flag: "wx" });
    const verifiedPackage = await inspectPluginPackage(archivePath).catch((error: unknown) => {
      throw pluginPackageError(
        "plugin_archive_invalid",
        error instanceof Error ? error.message : "Plugin archive could not be verified",
      );
    });
    if (verifiedPackage.digest !== input.plugin.digest
      || verifiedPackage.manifest.packageId !== input.plugin.packageId
      || verifiedPackage.manifest.version !== input.plugin.version
      || verifiedPackage.manifest.runtime.kind !== "worker_process") {
      throw pluginPackageError("plugin_archive_mismatch", "Plugin archive identity does not match the frozen claim");
    }
    await extractPluginArchive({
      archivePath,
      destination: packagePath,
      expectedArchiveSha256: input.plugin.package.archiveSha256,
    });
    await rename(staging, input.pluginRoot).catch(async (error: unknown) => {
      if (await inspectCachedPluginPackage(input.pluginRoot, input.plugin)) return;
      throw error;
    });
  } catch (error) {
    await removePluginPackage(staging);
    throw error;
  }
}

const pluginPackageLocks = new Map<string, Promise<void>>();

async function acquirePluginPackageLock(cacheRoot: string, archiveSha256: string, signal?: AbortSignal): Promise<() => void> {
  const key = resolve(cacheRoot, archiveSha256);
  const previous = pluginPackageLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const queued = previous.then(() => current);
  pluginPackageLocks.set(key, queued);
  await previous;
  if (signal?.aborted) {
    release();
    if (pluginPackageLocks.get(key) === queued) pluginPackageLocks.delete(key);
    throw pluginPackageError("plugin_cancelled", "Plugin package installation was cancelled");
  }
  return () => {
    release();
    if (pluginPackageLocks.get(key) === queued) {
      pluginPackageLocks.delete(key);
    }
  };
}

async function inspectCachedPluginPackage(
  pluginRoot: string,
  plugin: NonNullable<WorkerExecutionSnapshot["plugin"]>,
) {
  const verified = await inspectPluginPackage(resolve(pluginRoot, `${plugin.package.archiveSha256}.htplugin`)).catch(() => null);
  if (!verified
    || verified.archive.sha256 !== `sha256:${plugin.package.archiveSha256}`
    || verified.digest !== plugin.digest
    || verified.manifest.packageId !== plugin.packageId
    || verified.manifest.version !== plugin.version
    || verified.manifest.runtime.kind !== "worker_process") return null;
  if (!await inspectCachedPluginExtraction({
    archivePath: resolve(pluginRoot, `${plugin.package.archiveSha256}.htplugin`),
    packageRoot: resolve(pluginRoot, "package"),
  })) return null;
  return verified;
}

function providerDiagnosticPayload(error: unknown, secrets: readonly string[]): Record<string, unknown> | undefined {
  const value = record(error);
  const diagnostic = record(value?.providerDiagnostic);
  if (!diagnostic) return undefined;
  const allowed = ["code", "httpStatus", "type", "requestId", "message"] as const;
  const result: Record<string, unknown> = {};
  for (const key of allowed) {
    const candidate = diagnostic[key];
    if (typeof candidate === "string") result[key] = String(redactWorkerPayload(candidate, "", 0, secrets)).slice(0, 512);
    else if (typeof candidate === "number" && Number.isFinite(candidate)) result[key] = candidate;
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

/**
 * HTTP statuses that a provider reports when it is temporarily unwilling or
 * unable to serve a request. Retrying the same thread is the correct response;
 * failing the stage turns a passing outage into a human intervention.
 */
const TRANSIENT_PROVIDER_HTTP_STATUSES = new Set([429, 502, 503, 504]);

/**
 * Failure codes the platform already classifies as transient technical. Keeping
 * the Worker's own transient reporting inside the same vocabulary means the
 * platform retries it through its own budget (or asks a human only after that
 * budget is gone) instead of reading it as an unknown failure.
 */
const TRANSIENT_FAILURE_CODES = new Set([
  "provider_protocol_error",
  "provider_timeout",
  "timeout",
  "network_timeout",
  "network_unavailable",
  "service_unavailable",
  "plugin_storage_unavailable",
  "rate_limited",
  "connection_reset",
]);

/**
 * Provider error codes/types that mean "try again" even when the transport did
 * not carry an HTTP status (gateway-level JSON-RPC errors, relay rewrites).
 */
const TRANSIENT_PROVIDER_CODE_PATTERN = /(?:rate[_-]?limit|too[_-]?many[_-]?requests|overload|service[_-]?unavailable|server[_-]?error|temporarily[_-]?unavailable|upstream[_-]?unavailable|bad[_-]?gateway|gateway[_-]?timeout|\b429\b|\b502\b|\b503\b|\b504\b)/iu;

/**
 * The platform decides what to do with a failed stage from its code. Once the
 * Worker's own retry budget is gone, the failure is still a transient provider
 * problem, so it must be reported as one: the platform retries it inside its
 * budget instead of opening an intervention labelled "unrecognized failure".
 */
function transientProviderFailureCode(error: unknown): string {
  const diagnostic = providerDiagnosticOf(error);
  const httpStatus = diagnostic?.httpStatus ?? (typeof diagnostic?.code === "number" ? diagnostic.code : null);
  if (httpStatus === 429) return "rate_limited";
  if (httpStatus === 502 || httpStatus === 503 || httpStatus === 504) return "service_unavailable";
  for (const key of ["code", "type"] as const) {
    const value = diagnostic?.[key];
    if (typeof value !== "string") continue;
    if (/rate[_-]?limit|too[_-]?many[_-]?requests|\b429\b/iu.test(value)) return "rate_limited";
    if (/unavailable|overload|bad[_-]?gateway|gateway[_-]?timeout|\b50[234]\b/iu.test(value)) return "service_unavailable";
  }
  return "provider_timeout";
}

function providerDiagnosticOf(error: unknown): Record<string, unknown> | null {
  return record(record(error)?.providerDiagnostic);
}

/** Milliseconds the provider asked the caller to wait, when it said so. */
function providerRetryAfterMs(diagnostic: Record<string, unknown> | null): number | null {
  if (!diagnostic) return null;
  const candidates = [diagnostic.retryAfterMs, diagnostic.retry_after_ms, diagnostic.retryAfter, diagnostic.retry_after];
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0) {
      return Math.min(candidate, 60_000);
    }
  }
  return null;
}

/**
 * A turn failure the Worker may auto-continue: the provider refused or failed
 * the request for a transient reason, so a fresh turn on the same thread can
 * still finish the stage. Everything else (protocol errors, declared stage
 * failures, delivery failures, tool errors) must keep its existing behavior.
 */
export function isTransientProviderFailure(error: unknown): boolean {
  const diagnostic = providerDiagnosticOf(error);
  if (!diagnostic) return false;
  const httpStatus = diagnostic.httpStatus;
  if (typeof httpStatus === "number" && TRANSIENT_PROVIDER_HTTP_STATUSES.has(httpStatus)) return true;
  const numericCode = diagnostic.code;
  if (typeof numericCode === "number" && TRANSIENT_PROVIDER_HTTP_STATUSES.has(numericCode)) return true;
  for (const key of ["code", "type", "message"] as const) {
    const value = diagnostic[key];
    if (typeof value === "string" && value.trim() && TRANSIENT_PROVIDER_CODE_PATTERN.test(value)) return true;
  }
  return false;
}

/**
 * Exponential backoff for a transient turn failure, never shorter than the
 * delay the provider itself requested.
 */
export function computeTransientTurnRetryDelayMs(input: {
  baseDelayMs: number;
  retryIndex: number;
  requestedDelayMs: number | null;
}): number {
  if (input.baseDelayMs === 0) return 0;
  const backoff = Math.min(input.baseDelayMs * (2 ** Math.max(0, input.retryIndex)), 60_000);
  return Math.max(backoff, input.requestedDelayMs ?? 0);
}

/**
 * The turn a transient failure is retried with. The thread and its memory are
 * still alive, so replaying the whole stage prompt would restart work that has
 * already been done; the model is told to continue from where it stopped.
 */
export function transientContinuationPrompt(input: { attemptNo: number; reason: string | null }): string {
  return [
    "上游模型服务刚刚以临时故障（限流或服务不可用）中断了上一次请求，这不是任务失败或需求不清。",
    input.reason ? `故障摘要：${input.reason}` : null,
    "请直接从上次中断的位置继续完成同一阶段：不要重新开始，不要重复已经完成的步骤，也不要因为这次中断提出新的问题。",
    "继续。",
  ].filter((line): line is string => line !== null).join("\n");
}

function parseTerminalNotification(value: { method: string; params: unknown }): { success: boolean; output: unknown } | null {
  if (value.method === "turn/completed") {
    const turn = record(record(value.params)?.turn);
    const status = turn?.status;
    if (status === "completed") return { success: true, output: turn?.result ?? null };
    if (status === "failed" || status === "interrupted") return { success: false, output: turn?.error ?? value.params };
  }
  if (value.method === "turn/failed") return { success: false, output: value.params };
  // `error` is not a turn terminal: Codex 0.159.2+ reports retryable sampling
  // failures (for example `stream disconnected before completion`) with
  // `willRetry: true` and then retries the same turn. Treating it as terminal
  // makes the Worker abort the app-server and TUI while Codex is recovering.
  // `willRetry: false` is still a real, authoritative failure.
  if (value.method === "error") {
    const params = record(value.params);
    return params?.willRetry === true ? null : { success: false, output: value.params };
  }
  return null;
}

function checkpointProviderSessionId(checkpoint: unknown): string | undefined {
  const value = record(checkpoint);
  const provider = record(value?.provider);
  const candidate = provider?.threadId ?? value?.providerSessionId;
  return typeof candidate === "string" && candidate.trim() && candidate.length <= 256
    ? candidate
    : undefined;
}

function providerHarnessTransport(provider: AgentProvider): "codex_app_server" | "deepseek_acp" | "claude_sdk" {
  if (provider === "deepseek") return "deepseek_acp";
  if (provider === "claude") return "claude_sdk";
  return "codex_app_server";
}

function assertCheckpointProviderTransport(checkpoint: unknown, provider: AgentProvider): void {
  const transport = record(record(checkpoint)?.provider)?.transport;
  if (transport !== undefined && transport !== providerHarnessTransport(provider)) {
    throw workerError(
      "provider_resume_transport_mismatch",
      `Worker ${provider} cannot resume a checkpoint from another provider transport`,
    );
  }
}

function checkpointOutputSchema(checkpoint: unknown, node: unknown): unknown {
  const checkpointNode = record(record(checkpoint)?.node);
  const assignmentNode = record(node);
  return checkpointNode?.outputSchema
    ?? record(record(checkpoint)?.resultContract)?.outputSchema
    ?? assignmentNode?.outputSchema;
}

async function runProviderHarnessTurn(
  provider: Exclude<AgentProvider, "codex">,
  input: {
    dependencies: Parameters<typeof createWorkerRuntime>[0];
    cwd: string;
    model: string;
    environment: Record<string, string>;
    apiKey: string;
    checklistMcp?: { url: string; headers: Record<string, string> };
    prompt: string;
    communicationContext?: unknown;
    resumeSessionId?: string;
    requestedSessionId: string;
    structuredOutputSchema?: unknown;
    transientRetryMax: number;
    transientRetryDelayMs: number;
    runtimeSecrets: readonly string[];
    emitLifecycle(eventType: string, payloadSummary: unknown): Promise<void>;
    emitPhase(
      phase: string,
      status: WorkerLiveSessionPhase["status"],
      details?: { code?: string | null; summary?: string | null },
    ): Promise<void>;
    assertActive(): void;
    whileLeased<T>(operation: Promise<T>): Promise<T>;
    onHarness(harness: WorkerProviderHarness): void;
    createLiveSession?: typeof createProviderLiveSession;
    liveSession?: {
      sessionId: string;
      journal: LiveSessionJournal;
      connector: WorkerLiveSessionConnector;
    };
    onLiveSession?(handle: ProviderLiveSession): void;
  },
): Promise<{ success: boolean; output: unknown }> {
  if (!input.dependencies.providerHarness) {
    throw workerError("provider_unavailable", `Worker ${provider} harness is unavailable`);
  }
  const harness = await input.dependencies.providerHarness(provider, {
    cwd: input.cwd,
    model: input.model,
    environment: input.environment,
    apiKey: input.apiKey,
    ...(input.checklistMcp ? { checklistMcp: input.checklistMcp } : {}),
    ...(input.structuredOutputSchema === undefined
      ? {}
      : { structuredOutputSchema: input.structuredOutputSchema }),
  });
  if (!harness) throw workerError("provider_unavailable", `Worker ${provider} harness is unavailable`);
  input.onHarness(harness);
  try { input.assertActive(); } catch (error) { await harness.stop().catch(() => undefined); throw error; }
  if (input.liveSession) {
    if (!isWorkerProviderSessionHarness(harness)) {
      throw workerError("provider_live_session_unsupported", `Worker ${provider} harness cannot host a LiveSession`);
    }
    await input.emitPhase("tui.attach", "running");
    const liveFactory = input.createLiveSession ?? createProviderLiveSession;
    const live = liveFactory({
      provider,
      sessionId: input.liveSession.sessionId,
      prompt: input.prompt,
      cwd: input.cwd,
      ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}),
      requestedSessionId: input.requestedSessionId,
      ...(input.structuredOutputSchema === undefined
        ? {}
        : { structuredOutputSchema: input.structuredOutputSchema }),
      harness,
      journal: input.liveSession.journal,
      connector: input.liveSession.connector,
    });
    const unsubscribe = live.onEvent(async (event) => {
      if (event.type === "run.started") {
        await input.emitLifecycle("run.started", {
          ...(event.providerSessionId ? { providerSessionId: event.providerSessionId } : {}),
          providerTransport: event.providerTransport,
        });
      } else if (event.type === "agent.message.completed") {
        await input.emitLifecycle(event.type, { characterCount: [...event.text].length });
      } else if (event.type === "tool.requested" || event.type === "tool.started" || event.type === "tool.completed") {
        await input.emitLifecycle(event.type, { tool: event.tool });
      } else if (event.type === "approval.requested" || event.type === "checkpoint.created" || event.type === "artifact.produced") {
        await input.emitLifecycle(event.type, event.payload);
      }
    });
    input.onLiveSession?.(live);
    try {
      input.assertActive();
      await live.run();
      input.assertActive();
      const result = await input.whileLeased(live.result());
      input.assertActive();
      if (!result.success) {
        const failure = record(result.output);
        throw workerError(
          typeof failure?.errorCode === "string" ? failure.errorCode : "provider_error",
          typeof failure?.message === "string" ? failure.message : `Worker ${provider} turn failed`,
        );
      }
      return result;
    } finally {
      unsubscribe();
    }
  }
  input.assertActive();
  await harness.start();
  input.assertActive();
  let providerSessionId = input.resumeSessionId;
  for (let turnAttempt = 0; ; turnAttempt += 1) {
    input.assertActive();
    await input.emitPhase(`${provider}.turn`, "running", turnAttempt === 0 ? {} : {
      summary: `上游临时故障，正在自动继续（第 ${turnAttempt + 1} 次尝试）`,
    });
    let turnFailure: unknown = null;
    const terminalState: { event:
      | { type: "run.completed"; result: unknown }
      | { type: "run.failed"; errorCode: string; message: string }
      | { type: "run.cancelled" }
      | null } = { event: null };
    let assistantMessage = "";
    try {
      input.assertActive();
      await input.whileLeased((async () => {
      for await (const event of harness.runTurn({
        prompt: turnAttempt === 0
          ? input.prompt
          : withWorkerCommunicationLanguage(transientContinuationPrompt({
            attemptNo: turnAttempt,
            reason: (() => {
              const diagnostic = providerDiagnosticOf(turnFailure);
              const message = diagnostic?.message ?? diagnostic?.code;
              return typeof message === "string" ? message.slice(0, 512) : null;
            })(),
          }), input.communicationContext),
        ...(providerSessionId ? { resumeSessionId: providerSessionId } : {}),
        requestedSessionId: input.requestedSessionId,
        ...(input.structuredOutputSchema === undefined
          ? {}
          : { structuredOutputSchema: input.structuredOutputSchema }),
      })) {
        input.assertActive();
        if (event.type === "run.started") {
          providerSessionId = event.providerSessionId ?? providerSessionId;
          await input.emitLifecycle("run.started", {
            ...(event.providerSessionId ? { providerSessionId: event.providerSessionId } : {}),
            providerTransport: event.providerTransport,
          });
          continue;
        }
        if (event.type === "agent.message.completed") {
          assistantMessage = event.text;
          await input.emitLifecycle(event.type, { characterCount: [...event.text].length });
          continue;
        }
        if (event.type === "tool.requested" || event.type === "tool.started" || event.type === "tool.completed") {
          await input.emitLifecycle(event.type, { tool: event.tool });
          continue;
        }
        if (event.type === "approval.requested" || event.type === "checkpoint.created" || event.type === "artifact.produced") {
          await input.emitLifecycle(event.type, event.payload);
          continue;
        }
        terminalState.event = event as
          | { type: "run.completed"; result: unknown }
          | { type: "run.failed"; errorCode: string; message: string }
          | { type: "run.cancelled" };
      }
      })());
      input.assertActive();
    } catch (error) {
      turnFailure = error;
    }
    await input.emitPhase(
      `${provider}.turn`,
      terminalState.event?.type === "run.completed" ? "succeeded" : "failed",
      { code: terminalState.event?.type === "run.completed" ? null : terminalState.event?.type === "run.cancelled" ? "provider_cancelled" : "provider_turn_failed" },
    );
    if (terminalState.event?.type === "run.completed") {
      return {
        success: true,
        output: terminalState.event.result ?? (assistantMessage.trim() || null),
      };
    }
    if (terminalState.event?.type === "run.cancelled") {
      throw workerError("provider_cancelled", `${provider} turn was cancelled`);
    }
    if (terminalState.event?.type === "run.failed") {
      const message = String(redactWorkerPayload(terminalState.event.message, "", 0, input.runtimeSecrets)).slice(0, 4_000);
      turnFailure = Object.assign(workerError(terminalState.event.errorCode || "provider_error", message), {
        providerDiagnostic: {
          code: terminalState.event.errorCode,
          message,
        },
      });
    }
    if (!terminalState.event && !turnFailure) {
      turnFailure = workerError("provider_protocol_error", `${provider} harness ended without a terminal event`);
    }
    if (!isTransientProviderFailure(turnFailure)) throw turnFailure;
    if (turnAttempt >= input.transientRetryMax) {
      const failure = turnFailure as Error & { code: string; providerDiagnostic?: Record<string, unknown> };
      const message = failure.message;
      failure.code = transientProviderFailureCode(turnFailure);
      failure.message = `${message}（Worker 已自动继续 ${turnAttempt} 次仍未恢复）`;
      failure.providerDiagnostic = {
        ...(providerDiagnosticOf(turnFailure) ?? {}),
        transientRetriesExhausted: turnAttempt,
      };
      throw failure;
    }
    const diagnostic = providerDiagnosticOf(turnFailure);
    const retryDelayMs = computeTransientTurnRetryDelayMs({
      baseDelayMs: input.transientRetryDelayMs,
      retryIndex: turnAttempt,
      requestedDelayMs: providerRetryAfterMs(diagnostic),
    });
    await input.emitLifecycle("worker.turn.retrying", {
      state: "running",
      attemptNo: turnAttempt + 1,
      nextAttemptNo: turnAttempt + 2,
      retryDelayMs,
      httpStatus: typeof diagnostic?.httpStatus === "number" ? diagnostic.httpStatus : null,
      code: typeof diagnostic?.code === "string" ? diagnostic.code : null,
      type: typeof diagnostic?.type === "string" ? diagnostic.type : null,
      summary: typeof diagnostic?.message === "string" ? diagnostic.message.slice(0, 512) : null,
    });
    await input.whileLeased(sleep(retryDelayMs));
    input.assertActive();
  }
}

function completedAssistantMessage(
  value: { method: string; params: unknown },
  onDelta: (delta: string) => void,
): string | null {
  if (value.method === "item/agentMessage/delta") {
    const delta = record(value.params)?.delta;
    if (typeof delta === "string" && delta) onDelta(delta);
    return null;
  }
  if (value.method === "item/completed") {
    const item = record(record(value.params)?.item);
    if (item?.type !== "agentMessage") return null;
    const itemMessage = item.text;
    if (typeof itemMessage === "string" && itemMessage.trim()) return itemMessage;
    return null;
  }
  if (value.method !== "item/agentMessage/completed") return null;
  const params = record(value.params);
  const message = params?.message;
  if (typeof message === "string" && message.trim()) return message;
  const structuredMessage = record(message);
  if (typeof structuredMessage?.text === "string" && structuredMessage.text.trim()) return structuredMessage.text;
  return null;
}

function terminalOutput(turnResult: unknown, assistantMessage: string | null): unknown {
  if (turnResult === null || turnResult === undefined) return assistantMessage;
  if (record(turnResult) && Object.keys(turnResult).length === 0 && assistantMessage) return assistantMessage;
  return turnResult;
}

const STAGE_EXEC_STATUSES = new Set([
  "SUCCESS",
  "FAILED",
  "NEEDS_CLARIFICATION",
  "TIMEOUT",
  "OUTPUT_PARSE_FAILED",
]);

type DeclaredStageFailure = {
  status: "FAILED" | "NEEDS_CLARIFICATION" | "TIMEOUT" | "OUTPUT_PARSE_FAILED";
  code: string;
  summary: string;
  /**
   * Node the stage decided the Run must return to. The platform accepts any
   * node in the frozen Run snapshot, so a stage that finds its own input
   * invalid can send the Run back without anyone drawing a feedback edge.
   */
  suggestedRoute: string | null;
};

/**
 * Stage agents report through a fenced Stage result block in their final
 * message. The Worker used to forward only the surrounding prose and always
 * report `success`, so a stage that explicitly declared itself blocked still
 * advanced the Loop without producing anything. Honor an explicit non-SUCCESS
 * status; prose-only stages keep their previous behavior because their Loop
 * nodes carry no output contract to validate against.
 */
function declaredStageFailure(value: unknown): DeclaredStageFailure | null {
  const fromCandidate = (candidate: Record<string, unknown> | null): DeclaredStageFailure | null => {
    const status = candidate?.status;
    if (typeof status !== "string" || !STAGE_EXEC_STATUSES.has(status) || status === "SUCCESS") return null;
    const issueType = typeof candidate?.issueType === "string" ? candidate.issueType.trim() : "";
    const summary = typeof candidate?.summary === "string" ? candidate.summary.trim() : "";
    // Require the shape of a Stage result so unrelated tooling JSON that
    // happens to carry a `status` key cannot fail a healthy stage.
    const execId = typeof candidate?.execId === "string" ? candidate.execId.trim() : "";
    const confidence = candidate?.confidence;
    if (!execId && !(issueType && summary && typeof confidence === "number")) return null;
    const suggestedRoute = typeof candidate?.suggestedRoute === "string"
      ? candidate.suggestedRoute.trim()
      : "";
    const summaryRoute = /(?:^|\s)suggestedRoute\s*:\s*([A-Za-z0-9_-]{1,96})(?=$|[\s.,;])/u.exec(summary)?.[1] ?? "";
    return {
      status: status as DeclaredStageFailure["status"],
      code: /^[A-Za-z0-9_]{1,96}$/u.test(issueType) ? issueType : "stage_execution_failed",
      summary: summary.slice(0, 4_000) || "Stage declared itself unsuccessful",
      suggestedRoute: suggestedRoute && /^[A-Za-z0-9_-]{1,96}$/u.test(suggestedRoute)
        ? suggestedRoute
        : summaryRoute || null,
    };
  };
  // A relay that preserves the structured result reports the status directly.
  const direct = fromCandidate(record(value));
  if (direct) return direct;
  const texts: string[] = [];
  const declared = new Set<string>();
  const collect = (candidate: Record<string, unknown>) => {
    for (const key of ["artifacts", "evidence"]) {
      const values = candidate[key];
      if (Array.isArray(values)) for (const path of values.slice(0, 64)) {
        if (typeof path === "string" && REVIEW_ARTIFACT_PATH.test(path)) declared.add(path);
      }
    }
  };
  const visit = (candidate: unknown, depth: number): void => {
    if (depth > 4 || texts.length >= 64) return;
    if (typeof candidate === "string") {
      if (candidate.length <= 262_144) texts.push(candidate);
      return;
    }
    if (Array.isArray(candidate)) {
      for (const item of candidate.slice(0, 64)) visit(item, depth + 1);
      return;
    }
    const candidateRecord = record(candidate);
    if (!candidateRecord) return;
    collect(candidateRecord);
    for (const item of Object.values(candidateRecord)) visit(item, depth + 1);
  };
  visit(value, 0);
  for (const text of texts) {
    for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/giu)) {
      const raw = match[1]?.trim();
      if (!raw) continue;
      let decoded: unknown;
      try { decoded = JSON.parse(raw); } catch { continue; }
      const declared = fromCandidate(record(decoded));
      if (declared) return declared;
    }
  }
  return null;
}

function stageFailureError(failure: DeclaredStageFailure): Error & {
  code: string;
  stageFailure: DeclaredStageFailure;
} {
  return Object.assign(new Error(failure.summary), { code: failure.code, stageFailure: failure });
}

function structuredStageResult(value: unknown): unknown {
  if (record(value)) return value;
  if (typeof value !== "string" || value.length > 262_144) return value;
  const candidates: unknown[] = [];
  try { candidates.push(JSON.parse(value)); } catch { /* Try the final fenced result. */ }
  if (candidates.length === 0) {
    for (const match of value.matchAll(/```(?:json)?\s*([\s\S]*?)```/giu)) {
      try {
        const parsed: unknown = JSON.parse(match[1]!);
        if (typeof record(parsed)?.status === "string") candidates.push(parsed);
      } catch { /* A prose code example is not a Stage result. */ }
    }
  }
  if (candidates.length !== 1 || !record(candidates[0])) {
    throw workerError("stage_result_invalid", "Worker stage must return exactly one structured result");
  }
  return candidates[0];
}

function isTruncatedStageResult(value: unknown): boolean {
  if (typeof value !== "string" || value.length > 262_144) return false;
  const blocks = [...value.matchAll(/```(?:json)?\s*([\s\S]*?)(?:```|$)/giu)];
  const candidate = (blocks.length ? blocks.at(-1)?.[1] : value)?.trim();
  if (!candidate?.startsWith("{") || !/"(?:status|execId)"\s*:\s*"/u.test(candidate)) return false;
  try { JSON.parse(candidate); return false; } catch { /* Check for an unfinished JSON container. */ }
  const stack: string[] = [];
  let quoted = false;
  let escaped = false;
  for (const character of candidate) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === "{" || character === "[") stack.push(character);
    else if (character === "}" || character === "]") {
      if (stack.pop() !== (character === "}" ? "{" : "[")) return false;
    }
  }
  return stack.length > 0;
}

function isMalformedStageResult(value: unknown): boolean {
  if (typeof value !== "string" || value.length > 262_144) return false;
  try { JSON.parse(value); return false; } catch { /* Only malformed serialization is repairable. */ }
  // Repair serialization only. Multiple declared results remain ambiguous,
  // and a syntactically valid object must pass normal schema validation.
  const statuses = [...value.matchAll(/"status"\s*:\s*"([A-Z_]+)"/gu)]
    .filter(match => STAGE_EXEC_STATUSES.has(match[1]!));
  if (statuses.length !== 1) return false;
  try { structuredStageResult(value); return false; } catch { return true; }
}

function isMissingStageResult(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value !== "string" || value.length > 262_144) return false;
  // A complete JSON value belongs to schema validation, including a valid
  // array or checklist. Never turn its rejection into another execution turn.
  try { JSON.parse(value); return false; } catch { /* May be prose or fenced JSON. */ }
  for (const match of value.matchAll(/```(?:json)?\s*([\s\S]*?)```/giu)) {
    try { JSON.parse(match[1]!); return false; } catch { /* Not a complete JSON value. */ }
  }
  // Existing result declarations (including conflicting/unknown statuses)
  // are not missing. Truncation and malformed serialization have their own gates.
  return !/"status"\s*:/u.test(value);
}

function assertExecutionIdentity(assignment: LinuxWorkerAssignment, snapshot: WorkerExecutionSnapshot): void {
  if (assignment.executionIdentity === undefined) {
    if (snapshot.repository?.taskGit) throw workerError("worker_execution_identity_invalid", "Task execution requires authoritative Run identity");
    return;
  }
  const parsed = workerExecutionIdentitySchema.safeParse(assignment.executionIdentity);
  const identity = parsed.success ? parsed.data : null;
  const task = snapshot.repository?.taskGit;
  const input = record(assignment.inputSnapshot);
  if (!identity || identity.loopRunId !== assignment.loopRunId
    || (assignment.stageRef && identity.loopVersionId !== assignment.stageRef.loopVersionId)
    || (snapshot.repository !== undefined && identity.taskBranch !== snapshot.repository.branch)
    || (task && (identity.taskId !== task.taskId || identity.shortId !== task.shortId))
    || (identity.shortId && identity.taskBranch !== `task/${identity.shortId}`)
    || !input || Object.entries(identity).some(([key, value]) => input[key] !== value)
    || input.TASK_PROGRESS_PATH !== identity.progressPath) {
    throw workerError("worker_execution_identity_invalid", "Worker assignment Run, Task, branch, progress path or Loop Version identities disagree");
  }
}

function assertStageOutput(value: unknown, schemaValue: unknown): void {
  if (schemaValue === undefined) return;
  const candidate = record(value);
  const schema = record(schemaValue);
  if (!candidate || !schema || !validateStageOutput({ value: candidate, schema })) {
    throw workerError("stage_result_invalid", "Worker stage result does not match the frozen output schema");
  }
  if (candidate.status !== "SUCCESS") {
    throw workerError("stage_result_invalid", "Worker stage must return status SUCCESS to complete");
  }
}

async function assertStageCheckpoint(cwd: string, output: unknown, assignment: LinuxWorkerAssignment, environment: Record<string, string>): Promise<void> {
  const result = record(output)!;
  const identity = assignment.executionIdentity;
  if ((Object.hasOwn(result, "loopRunId") && result.loopRunId !== assignment.loopRunId)
    || (assignment.stageRef && Object.hasOwn(result, "loopDefinitionId") && result.loopDefinitionId !== assignment.stageRef.loopDefinitionId)
    || (identity && Object.hasOwn(result, "taskId") && result.taskId !== identity.taskId && result.taskId !== identity.shortId)) {
    throw workerError("stage_result_identity_mismatch", "Stage result belongs to another Run or Task");
  }
  const checkpoint = record(result.checkpoint);
  const repository = assignment.executionSnapshot.repository;
  if (!repository) throw workerError("stage_checkpoint_invalid", "Worker stage checkpoint has no repository");
  const expectedBranch = identity?.taskBranch ?? repository.branch;
  const git = async (args: string[]) => promisify(execFile)("git", ["-C", cwd, ...args], { env: {...process.env,...environment}, timeout: 30_000, maxBuffer: 1024 * 1024 });
  try {
    const branch = (await git(["branch", "--show-current"])).stdout.trim();
    if (branch !== expectedBranch) throw new Error("branch mismatch");
  } catch {
    throw workerError("stage_checkpoint_invalid", "Worker is not on the authoritative task branch");
  }
  if (!checkpoint) return;
  if (checkpoint.branch !== repository.branch || typeof checkpoint.commit !== "string") {
    throw workerError("stage_checkpoint_invalid", "Stage checkpoint does not match the assigned task branch");
  }
  try {
    await git(["cat-file", "-e", `${checkpoint.commit}^{commit}`]);
    await git(["merge-base", "--is-ancestor", checkpoint.commit, `refs/heads/${checkpoint.branch}`]);
  } catch {
    throw workerError("stage_checkpoint_invalid", "Stage checkpoint commit is missing or outside the assigned task branch");
  }
}

/**
 * 智能团队工序的工作目录：按 attemptId 隔离，不 clone 仓库。
 * 目录位于 Worker 状态卷内，保证同一 attempt 重试能复用、不同 attempt 互不干扰。
 */
async function prepareSmartTeamWorkspace(
  assignment: LinuxWorkerAssignment,
  stateDirectory: string,
): Promise<string> {
  const attemptId = assignment.smartTeamAttempt?.attemptId ?? assignment.loopRunId;
  const directory = join(stateDirectory, "smart-team-workspaces", attemptId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return directory;
}

/**
 * 把会话附件写到任务目录的 attachments/ 下，让智能员工能直接读文件，
 * 不必再自行鉴权下载。文件名做安全处理，避免路径穿越。
 */
export async function writeAssignmentAttachments(
  assignment: LinuxWorkerAssignment,
  workspace: string,
): Promise<string[]> {
  const raw = (assignment as { attachmentContents?: unknown }).attachmentContents;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const directory = join(workspace, "attachments");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const written: string[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const entry = item as { id?: unknown; name?: unknown; mimeType?: unknown; contentBase64?: unknown };
    if (typeof entry.name !== "string" || typeof entry.contentBase64 !== "string") continue;
    // 只取基名并剔除危险字符，防止写出任务目录。
    const safeName = basename(entry.name).replace(/[^\w.\-\u4e00-\u9fa5]/gu, "_").slice(0, 120) || "attachment";
    const target = join(directory, safeName);
    try {
      await writeFile(target, Buffer.from(entry.contentBase64, "base64"), { mode: 0o600 });
      written.push(target);
    } catch {
      // 单个附件写入失败不影响整体执行。
    }
  }
  return written;
}

async function pinRunStagePackage(stateDirectory: string, assignment: LinuxWorkerAssignment, stage: { stage: ProjectLoopStageContract; resources: ResolvedStageResources }): Promise<void> {
  const key = createHash("sha256").update(JSON.stringify([assignment.loopRunId, assignment.stageRef])).digest("hex");
  const directory = join(stateDirectory, "stage-package-pins");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, key + ".json");
  const fingerprint = JSON.stringify({ stage: stage.stage.fingerprint, resources: stage.resources.fingerprint });
  try { await writeFile(path, fingerprint, { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (await readFile(path, "utf8") !== fingerprint) throw workerError("stage_package_changed", "Stage Package differs from the first package pinned for this Run");
  }
}

async function stageExecutionEnvironment(cwd: string, assignment: LinuxWorkerAssignment): Promise<Record<string, string>> {
  const identity = assignment.executionIdentity;
  if (!identity) return {};
  const values: Record<string, string> = {
    LOOP_RUN_ID: identity.loopRunId,
    HUMANTHREAD_LOOP_RUN_ID: identity.loopRunId,
    TASK_ID: identity.taskId ?? "",
    TASK_SHORT_ID: identity.shortId ?? "",
    TASK_BRANCH: identity.taskBranch,
    LOOP_VERSION_ID: identity.loopVersionId,
    PRIMARY_REMOTE: assignment.executionSnapshot.repository?.sync?.remote ?? "origin",
    HUMANTHREAD_RUN_CONTINUATION: JSON.stringify(record(assignment.inputSnapshot)?._loopContinuation ?? null),
  };
  if (identity.progressPath) {
    values.TASK_PROGRESS_PATH = identity.progressPath;
    const taskFile = join(dirname(identity.progressPath), "task.md").replace(/\\/gu, "/");
    const taskText = await readFile(join(cwd, taskFile), "utf8").catch(() => null);
    if (taskText && taskText.includes("`" + identity.shortId + "`") && taskText.includes("`" + identity.progressPath + "`")) values.TASK_FILE = taskFile;
    const root = await realpath(cwd);
    const path = await realpath(join(root, identity.progressPath)).catch(() => null);
    if (!path || relative(root, path).startsWith("..")) throw workerError("worker_progress_invalid", "Task progress file is missing or outside the workspace");
    const document = parseDocument(await readFile(path, "utf8"), { uniqueKeys: true });
    if (document.errors.length > 0) throw workerError("worker_progress_invalid", "任务进度 YAML 格式无效，可能包含重复字段；请维护人员修复格式后从当前节点继续。");
    const progress = record(document.toJS({ maxAliasCount: 0 }));
    if (!progress || progress.taskId !== identity.shortId) throw workerError("worker_progress_invalid", "Task progress does not match authoritative Task identity");
    // Routed node input belongs to this activation. The mutable batch cursor
    // may already point at the next item after a delivery side effect, including
    // when this same node is retried after a failed result handoff.
    const input = record(assignment.inputSnapshot);
    const chapter = input?.chapterId ?? record(input?.output)?.chapterId
      ?? record(input?.appServer)?.chapterId ?? record(input?.provider)?.chapterId ?? progress.currentChapter;
    if (typeof chapter === "string") {
      values.CHAPTER_ID = chapter;
      values.CHAPTER_NUMBER = chapter.replace(/^CH-/u, "");
    }
    for (const [key, name] of [["chapterRange", "CHAPTER_RANGE"], ["chapterVersion", "CHAPTER_VERSION"], ["volumeNumber", "VOLUME_NUMBER"]] as const) {
      if (typeof progress[key] === "string") values[name] = progress[key];
    }
    if (progress.artifactPathTemplates !== undefined) {
      const templates = record(progress.artifactPathTemplates);
      if (!templates || Object.keys(templates).length > 32) throw workerError("worker_progress_invalid", "任务产物路径合同无效，请维护人员修复后从当前节点继续。");
      for (const [name, template] of Object.entries(templates)) {
        // Only path inputs are extensible; identity and process configuration
        // remain authoritative. Directory layout and business meaning belong
        // to the project contract, not the shared Worker.
        if (!/^[A-Z][A-Z_]{0,63}_PATH$/u.test(name) || Object.hasOwn(values, name) || typeof template !== "string"
          || template.length > 1_024) {
          throw workerError("worker_progress_invalid", "任务产物路径合同无效，请维护人员修复后从当前节点继续。");
        }
        const expanded = template.replace(/\$\{([A-Z_]+)\}/gu, (placeholder, key: string) => values[key] ?? placeholder);
        // Values are substituted into declared shell commands. Accept only
        // canonical relative paths that need no shell escaping.
        if (!/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/u.test(expanded) || expanded.split("/").some((part) => part === "." || part === ".." || !part)) {
          throw workerError("worker_progress_invalid", "任务产物路径未解析或不安全，请维护人员修复后从当前节点继续。");
        }
        let parent = resolve(root, expanded);
        let existing: string | null = null;
        while (!existing) {
          const metadata = await lstat(parent).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return null;
            throw workerError("worker_progress_invalid", "任务产物路径无法验证，请维护人员检查目录访问权限。");
          });
          if (metadata) {
            existing = await realpath(parent).catch(() => { throw workerError("worker_progress_invalid", "任务产物路径包含无效符号链接，请维护人员修复后从当前节点继续。"); });
          } else parent = dirname(parent);
        }
        if (relative(root, existing).startsWith("..")) throw workerError("worker_progress_invalid", "任务产物路径超出当前工作区，请维护人员修复后从当前节点继续。");
        values[name] = expanded;
      }
    }
  }
  return values;
}

async function assertStageQualityGate(input: {
  cwd: string; stage: ProjectLoopStageContract; output: unknown; environment: Record<string, string>;
  assertActive?: () => void;
}): Promise<void> {
  const result = record(input.output)!;
  if (typeof result.confidence !== "number" || result.confidence < input.stage.qualityGate.minConfidence) {
    throw workerError("stage_quality_gate_failed", "Stage confidence is below the required threshold");
  }
  const declared = new Set([
    ...(Array.isArray(result.artifacts) ? result.artifacts : []),
    ...(Array.isArray(result.evidence) ? result.evidence : []),
  ].filter((path): path is string => typeof path === "string"));
  const root = await realpath(input.cwd);
  const variables = { ...input.environment };
  for (const [key, name] of [["chapterId", "CHAPTER_ID"], ["chapterVersion", "CHAPTER_VERSION"], ["volumeNumber", "VOLUME_NUMBER"]] as const) {
    if (typeof result[key] === "string") {
      if (variables[name] && variables[name] !== result[key]) throw workerError("stage_result_identity_mismatch", "Stage result disagrees with task progress");
      variables[name] = result[key];
    }
  }
  if (variables.CHAPTER_ID) variables.CHAPTER_NUMBER = variables.CHAPTER_ID.replace(/^CH-/u, "");
  const expand = (value: string): string => value
    .replace(/\$\{([A-Z_]+)\}/gu, (placeholder, name: string) => variables[name] ?? placeholder)
    .replace(/<primaryRemote>/gu, variables.PRIMARY_REMOTE ?? "<primaryRemote>")
    .replace(/<shortId>/gu, variables.TASK_SHORT_ID ?? "<shortId>")
    .replace(/<task.md>/gu, variables.TASK_FILE ?? "<task.md>")
    .replace(/<task-shortId>/gu, variables.TASK_SHORT_ID ?? "<task-shortId>")
    .replace(/<chapterId>/gu, variables.CHAPTER_ID ?? "<chapterId>")
    .replace(/<NNN>/gu, variables.CHAPTER_NUMBER ?? "<NNN>")
    .replace(/CH-XXX/gu, variables.CHAPTER_ID ?? "CH-XXX");
  const required = new Set([
    ...input.stage.qualityGate.requiredArtifacts,
    ...input.stage.checklist.flatMap((item) => item.evidence),
  ]);
  const assertArtifacts = async () => {
    for (const template of required) {
      const path = expand(template);
      if (/\$\{|<[^>]+>|CH-XXX/u.test(path)) {
        throw workerError("stage_artifact_ambiguous", "阶段结果检查已暂停：执行规则中的文件路径未能解析。请维护人员修复路径绑定后从当前节点继续；无需重新提交确认，也无需填写内部变量。");
      }
      if (!declared.has(path)) throw workerError("stage_artifact_missing", "Stage did not declare required evidence: " + path);
      const target = await realpath(resolve(root, path)).catch(() => null);
      if (!target || relative(root, target).startsWith("..") || !(await stat(target)).isFile()) {
        throw workerError("stage_artifact_missing", "Stage required evidence is missing or outside the task workspace: " + path);
      }
    }
  };
  await assertArtifacts();
  for (const template of input.stage.qualityGate.commands ?? []) {
    input.assertActive?.();
    const command = expand(template);
    if (/\$\{|<[^>]+>/u.test(command)) throw workerError("stage_quality_gate_failed", "Stage quality command has unresolved inputs");
    try {
      await promisify(execFile)("/bin/sh", ["-c", command], { cwd: input.cwd, env: { ...process.env, ...variables }, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
    } catch {
      throw workerError("stage_quality_gate_failed", "Stage declared quality command failed");
    }
  }
  input.assertActive?.();
  await assertArtifacts();
}

/**
 * Review pages the stage named in its own Stage result. Both `artifacts` and
 * `evidence` are honored because the stage packages declare the review page in
 * either list. Returns undefined when the stage declared nothing, so the
 * caller keeps the previous upload-everything behavior.
 */
function declaredReviewArtifactPaths(value: unknown): string[] | undefined {
  const texts: string[] = [];
  const declared = new Set<string>();
  const collect = (candidate: Record<string, unknown>) => {
    for (const key of ["artifacts", "evidence"]) {
      const values = candidate[key];
      if (Array.isArray(values)) for (const path of values.slice(0, 64)) {
        if (typeof path === "string" && REVIEW_ARTIFACT_PATH.test(path)) declared.add(path);
      }
    }
  };
  const visit = (candidate: unknown, depth: number): void => {
    if (depth > 3 || texts.length >= 32) return;
    if (typeof candidate === "string") {
      if (candidate.length <= 262_144) texts.push(candidate);
      return;
    }
    if (Array.isArray(candidate)) {
      for (const item of candidate.slice(0, 64)) visit(item, depth + 1);
      return;
    }
    const candidateRecord = record(candidate);
    if (!candidateRecord) return;
    collect(candidateRecord);
    for (const item of Object.values(candidateRecord)) visit(item, depth + 1);
  };
  visit(value, 0);
  for (const text of texts) {
    for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/giu)) {
      const raw = match[1]?.trim();
      if (!raw) continue;
      let decoded: unknown;
      try { decoded = JSON.parse(raw); } catch { continue; }
      const candidate = record(decoded);
      if (!candidate) continue;
      for (const key of ["artifacts", "evidence"] as const) {
        const values = candidate[key];
        if (!Array.isArray(values)) continue;
        for (const entry of values.slice(0, 64)) {
          if (typeof entry === "string" && REVIEW_ARTIFACT_PATH.test(entry)) declared.add(entry);
        }
      }
    }
  }
  return declared.size > 0 ? [...declared] : undefined;
}

function deliveryFailure(evidence: WorkerDeliveryEvidence | null, requireGitDelivery: boolean): Error & { code: string } | null {
  if (!requireGitDelivery) return null;
  if (!evidence) return workerError("delivery_evidence_unavailable", "Linux Worker could not collect Git delivery evidence");
  if (!evidence.baseCommit || !evidence.headCommit || !evidence.remoteHeadCommit || evidence.headCommit !== evidence.remoteHeadCommit) {
    return workerError("delivery_not_pushed", "Task branch does not contain a pushed Worker commit");
  }
  if (evidence.commits.length === 0 || evidence.changedFiles.length === 0) {
    return workerError("delivery_no_changes", "Codex completed without a committed task change on the task branch");
  }
  if (!evidence.clean) return workerError("delivery_worktree_dirty", "Worker worktree contains uncommitted changes");
  return null;
}

/**
 * Worker 侧日志目标。
 *
 * 路径与网关索引约定一致：`<HT_WORKER_LOGS_ROOT>/<companyDigest>/<project>/<taskShortId>/<attempt>/worker.jsonl`。
 * 公司 ID 只用于派生目录摘要，不写进日志正文。任一前提缺失都返回 null（不落盘）。
 */
function createAssignmentLogSink(
  assignment: LinuxWorkerAssignment,
  stateDirectory: string,
): WorkerLogSink | null {
  const scope = assignment.workerLogScope;
  const logsRoot = process.env.HT_WORKER_LOGS_ROOT?.trim() || process.env.HUMANTHREAD_WORKER_LOGS_ROOT?.trim();
  if (!logsRoot || !scope?.companyRef || !scope.projectSlug || !scope.taskShortId) return null;
  try {
    return createWorkerLogSink({
      companyRef: scope.companyRef,
      projectSlug: scope.projectSlug,
      taskShortId: scope.taskShortId,
      attempt: assignment.smartTeamAttempt?.attemptId ?? assignment.loopNodeAttemptId,
      logsRoot,
      now: () => new Date(),
    });
  } catch {
    // 路径非法（例如相对 logsRoot）时不落盘，也不打断执行。
    void stateDirectory;
    return null;
  }
}

export function createWorkerRuntime(dependencies: {
  config: {
    instanceId: string;
    poolName?: string;
    runtime?: "docker" | "kubernetes";
    taskGroupName?: string;
    capabilities: Record<string, unknown>;
    pluginCapabilities?: PluginWorkerCapability[];
    resources?: WorkerResourceObservation;
    networkPolicies?: WorkerNetworkPolicyObservation[];
    assetKinds?: Array<"text" | "image" | "video" | "node">;
    secretScopes?: Array<"project" | "company">;
    requestedConcurrency: number;
    resourceLimits?: { gpuConcurrency: number; unityBuildConcurrency: number };
    stateDirectory: string;
    /** Platform endpoint used only to fetch the exact frozen plugin archive. */
    platformUrl?: string;
    /** Codex profile + version resolved by the entrypoint from the image catalogue. */
    codexProfile?: string;
    codexVersion?: string;
    /** Absolute PVC path of the verified Codex runtime, when the entrypoint installed one. */
    codexExecutable?: string;
    sessionJournalRetentionDays?: number;
    heartbeatIntervalMs?: number;
    /** How often a direct LiveSession's platform liveness is re-checked. */
    directSessionLivenessIntervalMs?: number;
    /**
     * How many times one stage turn is re-issued on the same thread when the
     * provider fails it for a transient reason (HTTP 429/502/503/504, upstream
     * rate limiting). The stage is only failed once this budget is exhausted.
     */
    transientTurnRetryMax?: number;
    /** Base backoff between transient turn retries; 0 disables the wait. */
    transientTurnRetryDelayMs?: number;
  };
  api: WorkerApi;
  outbox: WorkerOutbox;
  /** Downloads the exact package named by the claim; tests may inject it. */
  downloadPluginPackage?: (input: {
    session: WorkerSession;
    plugin: NonNullable<WorkerExecutionSnapshot["plugin"]>;
    destinationDirectory: string;
    assertActive: () => void;
  }) => Promise<{ archivePath: string; pluginRoot: string; cleanup(): Promise<void> }>;
  /**
   * Executes one claimed Worker plugin. Production downloads and verifies the
   * frozen archive before delegating to the isolated process runner; tests can
   * inject the same boundary without reaching object storage.
   */
  executePlugin?: PluginRuntimeExecutor;
  /**
   * Mints the process generation once per runtime. Injectable so tests can pin
   * the value; production defaults to a random UUID digest.
   */
  createProcessEpoch?: () => string;
    prepareWorktree(input: {
      agentRunId: string;
      repository: NonNullable<WorkerExecutionSnapshot["repository"]>;
      /** Stable owner of the checkout; prevents cross-run worktree reuse. */
      workspaceKey?: string;
      assertActive?: () => void;
      onLockAcquired?: (renew: (() => Promise<void>) | undefined) => void;
      taskGit?: NonNullable<NonNullable<WorkerExecutionSnapshot["repository"]>["taskGit"]>;
      environment?: Record<string, string>;
      reportPhase?: (event: WorkerWorktreePhaseEvent) => void | Promise<void>;
    }): Promise<WorkerWorktreePreparation | string>;
    appServer(options?: { transport?: "stdio" | "websocket" }): AppServer;
    /**
     * Resolves the provider-specific execution harness for a non-Codex
     * assignment. Codex keeps the app-server path; the other providers must
     * fail closed when this factory cannot build their harness. Injectable so
     * tests can exercise the routing without spawning a real CLI.
     */
    providerHarness?(provider: AgentProvider, input: {
      cwd: string;
      model: string;
      environment: Record<string, string>;
      apiKey: string;
      checklistMcp?: { url: string; headers: Record<string, string> };
      structuredOutputSchema?: unknown;
    }): Promise<WorkerProviderHarness | null>;
  /**
   * Builds the execution-side relay connector for one automatic Loop session.
   * Injectable so the runtime can be driven without a real Relay in tests.
   */
  createLiveSessionConnector?: (
    session: NonNullable<LinuxWorkerAssignment["liveSession"]>,
  ) => WorkerLiveSessionConnector;
  liveSessionJournal?: LiveSessionJournal;
  onLiveSession?: (input: {
    assignment: LinuxWorkerAssignment;
    provider: AgentProvider;
    appServer: AppServer | null;
    providerLiveSession?: ProviderLiveSession;
    threadId: string;
    cwd: string;
    codexHome: string;
    environment: Record<string, string>;
    /** Connector already opened before worktree preparation for this attempt. */
    connector?: WorkerLiveSessionConnector | null;
  }) => Promise<{
    close?(): Promise<void>;
    /**
     * Called once `turn/start` returns so the live session can steer the exact
     * turn the waiting tool call belongs to.
     */
    setActiveTurnId?(turnId: string): void;
  } | void>;
  onDirectLiveSession?: (input: {
    session: NonNullable<Awaited<ReturnType<WorkerApi["claim"]>>["liveSession"]>;
    provider: AgentProvider;
    appServer: AppServer | null;
    providerHarness: WorkerProviderHarness | null;
    threadId: string;
    cwd: string;
    codexHome: string;
  }) => Promise<{ close?(): Promise<void>; wait?(): Promise<void> } | void>;
  ensureDirectory?(path: string): Promise<void>;
  /**
   * Reads the review HTML pages the Agent wrote under `generated/reviews/`.
   * Injectable so runtime tests do not need a real workspace.
   */
  collectReviewArtifacts?(cwd: string): Promise<ReadonlyArray<{ relativePath: string; content: string }>>;
  onExecutionFailure?(failure: { agentRunId: string; code: string; summary: string }): void;
  /** Structured Worker-level notices (Codex runtime resolution, and similar). */
  onWorkerNotice?(notice: {
    event: string;
    state?: string;
    code?: string | null;
    profile?: string | null;
    version?: string | null;
    source?: string;
  }): void;
  now?: () => Date;
}): WorkerRuntime {
  const now = dependencies.now ?? (() => new Date());
  let session: WorkerSession | null = null;
  const processEpoch = (dependencies.createProcessEpoch ?? createWorkerProcessEpoch)();
  const codexRuntime = resolveCodexExecutable({
    stateDirectory: dependencies.config.stateDirectory,
    version: dependencies.config.codexVersion ?? null,
    ...(dependencies.config.codexExecutable === undefined
      ? {}
      : { executablePath: dependencies.config.codexExecutable }),
  });
  let codexRuntimeReported = false;
  let currentState: ReturnType<WorkerRuntime["state"]> = "offline";
  let draining = false;
  const active = new Set<Promise<void>>();
  const resourceLimits = dependencies.config.resourceLimits ?? { gpuConcurrency: 1, unityBuildConcurrency: 1 };
  const heartbeatIntervalMs = dependencies.config.heartbeatIntervalMs ?? 20_000;
  const sessionJournalRetentionDays = dependencies.config.sessionJournalRetentionDays ?? 30;
  const directSessionLivenessIntervalMs = dependencies.config.directSessionLivenessIntervalMs ?? 30_000;
  if (!Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 1 || heartbeatIntervalMs > 60_000) {
    throw workerError("invalid_arguments", "Linux Worker heartbeat interval is invalid");
  }
  if (!Number.isInteger(directSessionLivenessIntervalMs) || directSessionLivenessIntervalMs < 1 || directSessionLivenessIntervalMs > 600_000) {
    throw workerError("invalid_arguments", "Linux Worker direct session liveness interval is invalid");
  }
  if (!Number.isInteger(sessionJournalRetentionDays) || sessionJournalRetentionDays < 1 || sessionJournalRetentionDays > 3_650) {
    throw workerError("invalid_arguments", "Linux Worker session journal retention is invalid");
  }
  const transientTurnRetryMax = dependencies.config.transientTurnRetryMax ?? 5;
  const transientTurnRetryDelayMs = dependencies.config.transientTurnRetryDelayMs ?? 5_000;
  if (!Number.isInteger(transientTurnRetryMax) || transientTurnRetryMax < 0 || transientTurnRetryMax > 20) {
    throw workerError("invalid_arguments", "Linux Worker transient turn retry budget is invalid");
  }
  if (!Number.isInteger(transientTurnRetryDelayMs) || transientTurnRetryDelayMs < 0 || transientTurnRetryDelayMs > 300_000) {
    throw workerError("invalid_arguments", "Linux Worker transient turn retry delay is invalid");
  }
  let activeGpu = 0;
  let activeUnityBuilds = 0;
  let consecutiveTransportFailures = 0;
  let retryAfterMs = 0;

  const executeDirectLiveSession = async (
    registeredSession: WorkerSession,
    session: NonNullable<Awaited<ReturnType<WorkerApi["claim"]>>["liveSession"]>,
  ): Promise<void> => {
    if (!dependencies.onDirectLiveSession) {
      throw workerError("executor_not_configured", "Current Worker image does not support direct Worker sessions");
    }
    const snapshot = session.runtime;
    const provider = normalizeAgentProvider(snapshot.provider);
    const appServer = provider === "codex" ? dependencies.appServer({ transport: "websocket" }) : null;
    const providerHarness = provider === "codex"
      ? null
      : await dependencies.providerHarness?.(provider, {
          cwd: `${dependencies.config.stateDirectory}/direct-sessions/${session.sessionId}`,
          model: snapshot.model,
          environment: snapshot.projectMcpEnvironment ?? {},
          apiKey: snapshot.apiKey,
        }) ?? null;
    if (provider !== "codex" && !providerHarness) {
      throw workerError("provider_unavailable", `Worker ${provider} harness is unavailable`);
    }
    const cwd = `${dependencies.config.stateDirectory}/direct-sessions/${session.sessionId}`;
    const codexHome = `${dependencies.config.stateDirectory}/codex/${session.sessionId}`;
    await (dependencies.ensureDirectory ?? defaultEnsureDirectory)(cwd);
    let handle: { close?(): Promise<void>; wait?(): Promise<void> } | null = null;
    let livenessTimer: ReturnType<typeof setInterval> | null = null;
    // Resolves when the platform reports the session gone, which releases the
    // `await handle?.wait?.()` below and lets the finally block tear the TUI
    // down instead of holding this worker's concurrency slot forever.
    let sessionEnded: (() => void) | null = null;
    const sessionEndedSignal = new Promise<void>((resolve) => { sessionEnded = resolve; });
    try {
      if (appServer) await appServer.start({
        cwd,
        codexHome,
        ...(codexRuntime.source === "pvc" ? { executable: codexRuntime.executable } : {}),
        endpoint: snapshot.endpoint,
        apiKey: snapshot.apiKey,
        model: snapshot.model,
        reasoningEffort: snapshot.reasoningEffort,
        sessionId: session.sessionId,
        ...(snapshot.projectMcpServers?.length ? { projectMcpServers: snapshot.projectMcpServers } : {}),
        ...(snapshot.projectMcpEnvironment && Object.keys(snapshot.projectMcpEnvironment).length > 0
          ? { runtimeEnvironment: snapshot.projectMcpEnvironment }
          : {}),
      });
      let threadId = "";
      if (appServer) {
        const thread = await appServer.request("thread/start", {
          cwd,
          model: snapshot.model,
          sandbox: "danger-full-access",
          approvalPolicy: "never",
        });
        threadId = extractId(thread, "threadId") ?? extractId(thread, "thread") ?? "";
        if (!threadId) throw workerError("provider_protocol_error", "Codex app-server did not return a thread ID");
        await enableThreadMemory({ request: (method, params) => appServer.request(method, params), threadId });
      }
      handle = await dependencies.onDirectLiveSession({
        session,
        provider,
        appServer,
        providerHarness,
        threadId,
        cwd,
        codexHome,
      }) ?? null;
      const probe = dependencies.api.isSessionActive;
      if (probe && session.sessionId) {
        livenessTimer = setInterval(() => {
          void probe(registeredSession, session.sessionId)
            .then((stillActive) => { if (!stillActive) sessionEnded?.(); })
            // A probe failure is not proof the session ended; keep the TUI and
            // retry on the next tick rather than dropping a live session.
            .catch(() => undefined);
        }, directSessionLivenessIntervalMs);
        livenessTimer.unref?.();
      }
      await Promise.race([
        handle?.wait?.() ?? Promise.resolve(),
        sessionEndedSignal,
      ]);
    } finally {
      if (livenessTimer) clearInterval(livenessTimer);
      await handle?.close?.().catch(() => undefined);
      await providerHarness?.stop().catch(() => undefined);
      await appServer?.stop();
    }
  };

  const registerSession = async (): Promise<WorkerSession> => {
    currentState = "registering";
    const registered = await dependencies.api.register({
      instanceId: dependencies.config.instanceId,
      ...(dependencies.config.poolName ? { poolName: dependencies.config.poolName } : {}),
      runtime: dependencies.config.runtime ?? "docker",
      ...(dependencies.config.taskGroupName ? { taskGroupName: dependencies.config.taskGroupName } : {}),
      capabilities: dependencies.config.capabilities,
      ...(dependencies.config.pluginCapabilities?.length
        ? { pluginCapabilities: dependencies.config.pluginCapabilities }
        : {}),
      ...(dependencies.config.resources === undefined ? {} : { resources: dependencies.config.resources }),
      ...(dependencies.config.networkPolicies === undefined
        ? {}
        : { networkPolicies: dependencies.config.networkPolicies }),
      ...(dependencies.config.assetKinds === undefined ? {} : { assetKinds: dependencies.config.assetKinds }),
      ...(dependencies.config.secretScopes === undefined ? {} : { secretScopes: dependencies.config.secretScopes }),
      requestedConcurrency: dependencies.config.requestedConcurrency,
      processEpoch,
      ...(dependencies.config.codexProfile === undefined ? {} : { codexProfile: dependencies.config.codexProfile }),
      // The platform may only record a version this process actually resolved
      // from the PVC. A baseline fallback is reported by source, never by a
      // pinned version that may not be the one running.
      ...(codexRuntime.source === "pvc" && dependencies.config.codexVersion !== undefined
        ? { codexVersion: dependencies.config.codexVersion }
        : {}),
    });
    session = registered;
    if (!codexRuntimeReported) {
      // 启动核实的结果必须留痕：版本不一致时要能从日志看出这台 Worker 实际
      // 跑的是 PVC 版本还是镜像兜底版本。
      codexRuntimeReported = true;
      dependencies.onWorkerNotice?.({
        event: codexRuntime.source === "pvc" ? "worker.codex.version_resolved" : "worker.codex.version_fallback",
        state: "online",
        profile: dependencies.config.codexProfile ?? null,
        version: codexRuntime.source === "pvc" ? codexRuntime.version : null,
        source: codexRuntime.source,
      });
    }
    return registered;
  };

  const sendEvent = async (activeSession: WorkerSession, event: WorkerLifecycleEvent): Promise<void> => {
    try {
      await dependencies.api.reportEvent(activeSession, event);
    } catch (error) {
      await dependencies.outbox.enqueue({ type: "event", payload: { event } });
      throw error;
    }
  };

  const sendResult = async (activeSession: WorkerSession, result: WorkerResult): Promise<void> => {
    try {
      await dependencies.api.reportResult(activeSession, result);
    } catch (error) {
      try {
        await dependencies.outbox.enqueue({ type: "result", payload: { result } });
      } catch (outboxError) {
        // Without durable terminal evidence we cannot safely claim that the
        // completed Codex turn will reach the platform. Preserve the original
        // delivery failure as cause, but expose a specific infrastructure
        // fault so operators can repair the state volume instead of retrying
        // an already-completed turn.
        const unavailable = workerError(
          "worker_outbox_unavailable",
          "Worker cannot durably store its terminal result for replay",
        );
        Object.assign(unavailable, { cause: error, outboxCause: outboxError });
        throw unavailable;
      }
      // The terminal execution result is durably queued. Its delivery will be
      // retried with lease heartbeats on the next worker tick; callers must
      // not reinterpret an acknowledgement delay as a failed Codex turn.
      return;
    }
  };

  /**
   * A terminal result is not complete until the platform accepts it.  Replay
   * keeps its lease alive before every retained lifecycle/result delivery so
   * a temporary platform rejection cannot turn finished work into a false
   * `lease_expired` failure.
   */
  const replayOutbox = async (activeSession: WorkerSession): Promise<boolean> => {
    const records = await dependencies.outbox.read();
    const acknowledged: string[] = [];
    let deliveryBlocked = false;
    // 一条记录最多尝试这么久；超过后不再阻塞认领新任务。
    // 没有这个上限，一条永远投递不出去的陈旧记录会让常驻 Worker 停摆
    // 整个 outbox 保留期（默认 7 天）。
    const blockingDeadlineMs = 30 * 60_000;
    const nowMs = now().getTime();
    for (const entry of records) {
      const payload = record(entry.payload);
      try {
        if (entry.type === "event" && payload?.event) {
          const event = payload.event as WorkerLifecycleEvent;
          await dependencies.api.heartbeat(activeSession, event, { processEpoch });
          await dependencies.api.reportEvent(activeSession, event);
        } else if (entry.type === "result" && payload?.result) {
          const result = payload.result as WorkerResult;
          await dependencies.api.heartbeat(activeSession, result, { processEpoch });
          await dependencies.api.reportResult(activeSession, result);
        }
        else { acknowledged.push(entry.id); continue; }
        acknowledged.push(entry.id);
      } catch (error) {
        // A terminal assignment can no longer accept its queued records under
        // its old lease. The platform decides from the Attempt identity whether
        // the late result is recoverable, so the Worker keeps the record queued
        // and moves on instead of deleting terminal evidence. Records whose
        // assignment can never converge age out through the outbox retention
        // window, and they no longer block later records from replaying.
        const code = error && typeof error === "object" ? Reflect.get(error, "code") : null;
        if (code === "stale_lease") {
          // 保留记录供晚到的平台恢复判定使用，但本轮的其它记录继续投递；
          // 超过阻塞窗口后不再阻塞认领，避免常驻 Worker 被陈旧记录卡死。
          const createdAtMs = Date.parse(String(entry.createdAt ?? ""));
          if (!Number.isFinite(createdAtMs) || nowMs - createdAtMs < blockingDeadlineMs) {
            deliveryBlocked = true;
          }
          continue;
        }
        // An expired pool session can be recovered by registering again. Do
        // not hide that condition behind a pending-delivery state.
        if (code === "worker_pool_unauthorized") throw error;
        // 已终结的 assignment（attempt 已 superseded/failed）无法再用旧租约
        // 上报；这类记录不应永久阻塞后续任务认领，丢弃并留出走箱证据。
        // 这些错误说明记录与当前会话/任务身份已不匹配，重试永远不会成功：
        // 确认丢弃，避免永久占住 outbox 阻塞常驻 Worker。
        if (code === "gateway_worker_request_failed" || code === "worker_pool_unauthorized"
          || code === "gateway_execution_report_conflict" || code === "collaboration_attempt_not_found"
          || code === "gateway_execution_assignment_invalid" || code === "gateway_execution_assignment_unavailable"
          || code === "worker_session_scope_mismatch" || code === "worker_session_unauthorized"
          || code === "worker_session_required") {
          acknowledged.push(entry.id);
          continue;
        }
        // 只有「可能恢复」的错误才阻塞后续认领：这类记录承载终态证据，
        // 丢掉会丢事实。其余错误（身份不匹配、任务已终结、会话被拒等）
        // 重试永远不会成功，会永久占住 outbox，直接确认丢弃。
        const recoverable = code === null || code === "gateway_upstream_unavailable"
          || code === "worker_transport_unavailable" || code === "ECONNREFUSED"
          || code === "ETIMEDOUT" || code === "ENOTFOUND";
        if (!recoverable) {
          acknowledged.push(entry.id);
          continue;
        }
        deliveryBlocked = true;
        continue;
      }
    }
    if (acknowledged.length > 0) await dependencies.outbox.acknowledge(acknowledged);
    return !deliveryBlocked;
  };

  const execute = async (registeredSession: WorkerSession, assignment: LinuxWorkerAssignment): Promise<void> => {
    let activeSession = registeredSession;
    const parsedSnapshot = parseExecutionSnapshot(assignment.executionSnapshot);
    const builtInWorkerAction = workerBuiltInAction(assignment.node);
    let appServer: AppServer | null = null;
    const subscription: { unsubscribe: (() => void) | null } = { unsubscribe: null };
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let lockTimer: ReturnType<typeof setInterval> | null = null;
    let resourcesReserved = false;
    let terminalResult: WorkerResult | null = null;
    let executionError: unknown = null;
    let preparedWorktreeCleanup: (() => Promise<void>) | null = null;
    let renewWorktreeLock: (() => Promise<void>) | null = null;
    let leaseRevoked: Error | null = null;
    const assertActive = (): void => { if (leaseRevoked) throw leaseRevoked; };
    const executionAbort = new AbortController();
    let resolveLeaseRevoked!: (error: Error) => void;
    const leaseRevocation = new Promise<Error>((resolve) => { resolveLeaseRevoked = resolve; });
    const whileLeased = <T>(operation: Promise<T>): Promise<T> => Promise.race([
      operation, leaseRevocation.then((error) => { throw error; }),
    ]);
    const revokeExecution = (error: Error): void => {
      if (leaseRevoked) return;
      leaseRevoked = error;
      executionAbort.abort(error);
      resolveLeaseRevoked(error);
      void appServer?.stop().catch(() => undefined);
      void (providerHarness as WorkerProviderHarness | null)?.stop().catch(() => undefined);
      void providerLiveSession?.close().catch(() => undefined);
    };
    let hasUndeliveredEvents = false;
    let liveSessionHandle: { close?(): Promise<void>; setActiveTurnId?(turnId: string): void } | null = null;
    let providerLiveSession: ProviderLiveSession | undefined;
    let eventDelivery = Promise.resolve();
    let nextEventSequence = assignment.acceptedThroughSequence;
    let finalAssistantMessage: string | null = null;
    let liveSessionConnector: WorkerLiveSessionConnector | null = null;
    let liveSessionDegraded = false;
    let providerHarness: WorkerProviderHarness | null = null;
    let synchronizedGit: WorkerGitSyncResult | null = null;
    let pluginTerminalOutcome: PluginRunOutcome | null = null;
    // Phase frames are display-only and live in the relay's memory, so a page
    // reload or relay restart lost every phase. Mirror each transition into a
    // durable `loop.node.execution_phase_changed` event so the attempt snapshot
    // (and therefore the Loop page) can be rebuilt from the database.
    const phaseSnapshot = {
      phase: null as string | null,
      status: null as WorkerLiveSessionPhase["status"] | null,
    };
    const persistPhase = (
      phase: string,
      status: WorkerLiveSessionPhase["status"],
      frame: WorkerLiveSessionPhase,
    ): void => {
      if (phaseSnapshot.phase === phase && phaseSnapshot.status === status) return;
      phaseSnapshot.phase = phase;
      phaseSnapshot.status = status;
      const payload = {
        phase,
        status,
        startedAt: frame.startedAt,
        finishedAt: frame.finishedAt,
        code: frame.code,
        summary: frame.summary,
      };
      // Sequence numbers are allocated synchronously so the shared delivery
      // chain stays monotonic. The platform fences appends on
      // `lastEventSequence < sequence`, so a phase event must never overtake an
      // already-queued lifecycle event. A dropped phase event leaves a gap,
      // which that fence tolerates.
      const event = assignmentEvent(
        assignment,
        ++nextEventSequence,
        EXECUTION_PHASE_EVENT_TYPE,
        payload,
        now,
        runtimeSecrets,
      );
      eventDelivery = eventDelivery.then(async () => {
        // Once a lifecycle event is only queued in the outbox, the platform has
        // not seen its sequence yet. Persisting a later phase event now would
        // advance the platform's monotonic fence past that queued evidence and
        // make its replay look stale. Degrade with the rest of the stream
        // instead; the phase snapshot is diagnostic.
        if (hasUndeliveredEvents) return;
        try {
          // Deliver straight to the platform instead of going through
          // `emitLifecycle`: the outbox exists for terminal evidence, and a
          // missing phase snapshot must never queue ahead of the result that
          // ends the assignment.
          await dependencies.api.reportEvent(activeSession, event);
        } catch {
          // Phase persistence is diagnostic. A rejected append must never fail
          // or delay the business assignment that is already running.
        }
      });
    };
    const emitPhase = async (
      phase: string,
      status: WorkerLiveSessionPhase["status"],
      details: { code?: string | null; summary?: string | null; startedAt?: Date; finishedAt?: Date | null } = {},
    ): Promise<void> => {
      const frame: WorkerLiveSessionPhase = {
        phase,
        status,
        startedAt: (details.startedAt ?? now()).toISOString(),
        finishedAt: details.finishedAt === undefined
          ? (status === "running" || status === "pending" ? null : now().toISOString())
          : details.finishedAt?.toISOString() ?? null,
        code: details.code ?? null,
        summary: details.summary ?? null,
      };
      persistPhase(phase, status, frame);
      if (!liveSessionConnector || liveSessionDegraded) return;
      await liveSessionConnector.publishPhase(frame).catch(() => {
        // Phase reporting is display-only: a relay problem must never fail the
        // business assignment that is already committed to run.
        liveSessionDegraded = true;
      });
    };
    const runPhase = async <T>(
      phase: string,
      action: () => Promise<T>,
      summary?: string,
    ): Promise<T> => {
      const startedAt = now();
      await emitPhase(phase, "running", { startedAt, summary: summary ?? null });
      try {
        assertActive();
        const result = await action();
        assertActive();
        await emitPhase(phase, "succeeded", { startedAt });
        return result;
      } catch (error) {
        const code = error && typeof error === "object" && typeof Reflect.get(error, "code") === "string"
          ? String(Reflect.get(error, "code"))
          : "worker_execution_failed";
        await emitPhase(phase, "failed", { startedAt, code });
        throw error;
      }
    };
    const reportWorktreePhase = (event: WorkerWorktreePhaseEvent): void => {
      const frame: WorkerLiveSessionPhase = {
        phase: event.phase,
        status: event.status,
        startedAt: now().toISOString(),
        finishedAt: event.status === "running" ? null : now().toISOString(),
        code: event.code ?? null,
        summary: event.action ? `worktree.${event.action}` : null,
      };
      persistPhase(event.phase, event.status, frame);
      if (!liveSessionConnector || liveSessionDegraded) return;
      liveSessionConnector.publishPhase(frame).catch(() => {
        liveSessionDegraded = true;
      });
    };
    const executionApiKey = typeof assignment.executionCredentials?.apiKey === "string"
      ? assignment.executionCredentials.apiKey.trim()
      : "";
    const credentialRequirements = [...new Map((assignment.credentialRequirements ?? []).map((requirement) => [
      [requirement.name, requirement.purpose, requirement.version].join("\0"),
      requirement,
    ])).values()].sort((left, right) => (
      left.name.localeCompare(right.name)
        || left.purpose.localeCompare(right.purpose)
        || left.version - right.version
    ));
    let requestedCredentials = assignment.executionCredentials?.environment ?? {};
    const requestExecutionCredentials = async (
      purposes: readonly ("git" | "database" | "license" | "mcp" | "other")[],
    ): Promise<void> => {
      const requirements = credentialRequirements.filter((requirement) => purposes.includes(requirement.purpose));
      if (requirements.length === 0) return;
      if (!dependencies.api.requestCredentials) {
        throw workerError(
          "gateway_credential_request_unavailable",
          "Gateway Worker cannot request the credentials frozen for this assignment",
        );
      }
      const grants = await dependencies.api.requestCredentials(activeSession, requirements);
      const expected = new Set(requirements.map(({ name, version }) => `${name}\0${version}`));
      const actual = new Map(grants.map((grant) => [grant.name, grant]));
      if (actual.size !== grants.length
        || grants.some((grant) => !expected.has(`${grant.name}\0${grant.version}`))
        || requirements.some(({ name, version }) => actual.get(name)?.version !== version)) {
        throw workerError(
          "gateway_credential_response_invalid",
          "Gateway credential response is incomplete",
        );
      }
      requestedCredentials = {
        ...requestedCredentials,
        ...Object.fromEntries(grants.map((grant) => [grant.name, grant.value])),
      };
    };
    let runtimeSecrets: string[] = [
      executionApiKey,
      ...Object.values(assignment.executionCredentials?.environment ?? {}),
    ];
    const heartbeat = async (): Promise<void> => {
      let refreshed = false;
      for (let retry = 0; ; retry += 1) {
        assertActive();
        try {
          await dependencies.api.heartbeat(activeSession, assignment, { processEpoch });
          break;
        } catch (error) {
          const code = error && typeof error === "object" ? Reflect.get(error, "code") : null;
          if (code === "worker_pool_unauthorized" && !refreshed) {
            activeSession = await registerSession();
            refreshed = true;
            currentState = "running";
            retry -= 1;
            continue;
          }
          // Heartbeats are idempotent for this exact lease and process epoch.
          // A lost HTTP connection at a preparation boundary must not discard
          // the worktree or consume a new business Attempt. The successful
          // retry still lets the platform reject an expired/superseded lease.
          const transportFailure = code === "provider_transport_timeout" || code === "provider_transport_error"
            || (error instanceof TypeError && error.message === "fetch failed");
          if (!transportFailure || retry >= 2) throw error;
          await whileLeased(sleep(1_000));
        }
      }
      assertActive();
      await renewWorktreeLock?.();
    };
    // Worker 侧日志落盘：设计约定 Worker 直写共享 /logs，网关只读索引。
    // 未配置 HT_WORKER_LOGS_ROOT 或缺少作用域时保持 no-op，绝不猜测路径。
    const logSink = createAssignmentLogSink(assignment, dependencies.config.stateDirectory);
    const emitLifecycle = (eventType: string, payloadSummary: unknown): Promise<void> => {
      const event = assignmentEvent(assignment, ++nextEventSequence, eventType, payloadSummary, now, runtimeSecrets);
      // 先落盘再上报：共享存储写成功才算“采集成功”，与网关侧链路一致。
      void logSink?.record({
        level: "info",
        message: eventType,
        fields: { sequence: event.sequence, payloadSummary: event.payloadSummary },
      });
      eventDelivery = eventDelivery.then(async () => {
        if (hasUndeliveredEvents) {
          await dependencies.outbox.enqueue({ type: "event", payload: { event } });
          return;
        }
        try {
          await sendEvent(activeSession, event);
        } catch {
          hasUndeliveredEvents = true;
        }
      });
      return eventDelivery;
    };
    try {
      await emitLifecycle("worker.assignment.claimed", { state: "claimed" });
      // The observation socket opens before repository work so the browser can
      // already distinguish "waiting on Git" from "nothing started".
      const liveSession = assignment.liveSession;
      if (liveSession && dependencies.createLiveSessionConnector) {
        liveSessionConnector = dependencies.createLiveSessionConnector(liveSession);
        await liveSessionConnector.start().catch(() => {
          liveSessionDegraded = true;
        });
        await emitPhase("assignment.claimed", "succeeded", { startedAt: now() });
      }
      if (!parsedSnapshot || (builtInWorkerAction === null && !parsedSnapshot.plugin && !executionApiKey)) {
        throw workerError("configuration_required", "Linux Worker assignment has no complete immutable Codex configuration");
      }
      assertExecutionIdentity(assignment, parsedSnapshot);
      const modelSnapshot = parsedSnapshot.model;
      if (builtInWorkerAction === null && !parsedSnapshot.plugin && !modelSnapshot) {
        throw workerError("configuration_required", "Linux Worker Agent assignment has no model configuration");
      }
      const provider = modelSnapshot?.provider ?? "codex";
      assertCheckpointProviderTransport(assignment.checkpointSnapshot, provider);
      if (parsedSnapshot.workerInstanceId !== undefined && parsedSnapshot.workerInstanceId !== dependencies.config.instanceId) {
        throw workerError("worker_affinity_mismatch", "Linux Worker assignment is bound to a different Worker instance");
      }
      if (
        (parsedSnapshot.resources.gpu && activeGpu >= resourceLimits.gpuConcurrency)
        || (parsedSnapshot.resources.unityBuild && activeUnityBuilds >= resourceLimits.unityBuildConcurrency)
      ) {
        throw workerError("resource_concurrency_unavailable", "Linux Worker resource concurrency is unavailable");
      }
      if (parsedSnapshot.resources.gpu) activeGpu += 1;
      if (parsedSnapshot.resources.unityBuild) activeUnityBuilds += 1;
      resourcesReserved = true;
      currentState = "preparing";
      await whileLeased(requestExecutionCredentials(["git"]));
      runtimeSecrets = [
        executionApiKey,
        ...Object.values(assignment.executionCredentials?.environment ?? {}),
        ...Object.values(requestedCredentials),
      ];
      // The lease is only 60s and a cold clone or a slow network can exceed it
      // before the provider starts. Begin heartbeating as soon as the work is
      // committed to this Worker so preparation cannot expire the lease and
      // turn a healthy run into a terminal `lease_expired`.
      await heartbeat();
      // Local ownership survives platform outages. Retain it through shutdown
      // until all awaited workspace operations and providers have stopped.
      let renewingLock = false;
      lockTimer = setInterval(() => {
        if (renewingLock || !renewWorktreeLock) return;
        renewingLock = true;
        void renewWorktreeLock().catch((error: unknown) => {
          revokeExecution(error instanceof Error ? error : workerError("stale_lease", "Workspace lock renewal failed"));
        }).finally(() => { renewingLock = false; });
      }, Math.min(heartbeatIntervalMs, 30_000));
      heartbeatTimer = setInterval(() => {
        void heartbeat().catch((error: unknown) => {
          currentState = "degraded";
          const code = error && typeof error === "object" ? Reflect.get(error, "code") : null;
          if (code === "stale_lease" || code === "worker_pool_unauthorized") {
            revokeExecution(error as Error);
          }
        });
      }, heartbeatIntervalMs);
      if (parsedSnapshot.plugin) {
        const plugin = parsedSnapshot.plugin;
        if (plugin.package.scanStatus !== "passed") {
          throw workerError("plugin_scan_pending", "Plugin package scan has not passed");
        }
        const capability = dependencies.config.pluginCapabilities?.find((candidate) => (
          candidate.packageId === plugin.packageId
          && candidate.version === plugin.version
          && candidate.digest === plugin.digest
          && candidate.nodeType === plugin.nodeType
          && candidate.protocolVersion === 1
        ));
        const isolationAvailable = capability?.healthy === true
          && capability.isolation.some((isolation) => isolation.healthy && isolation.network === plugin.networkPolicy);
        if (!isolationAvailable) {
          throw workerError(
            "plugin_isolation_unavailable",
            `Worker cannot enforce the plugin's ${plugin.networkPolicy} network policy`,
          );
        }
        await emitLifecycle("worker.plugin.started", {
          packageId: plugin.packageId,
          version: plugin.version,
          digest: plugin.digest,
          nodeType: plugin.nodeType,
        });
        const executePlugin = dependencies.executePlugin ?? createFrozenPluginExecutor({
          api: dependencies.api,
          session: activeSession,
          assignment,
          stateDirectory: dependencies.config.stateDirectory,
          grantedCredentials: requestedCredentials,
        });
        const pluginStartedAt = Date.now();
        try {
          pluginTerminalOutcome = await whileLeased(executePlugin({
            plugin,
            input: assignment.inputSnapshot,
            config: record(assignment.node)?.config,
            attemptId: assignment.loopNodeAttemptId,
            ...(assignment.pluginWaitResume === undefined ? {} : { resume: assignment.pluginWaitResume }),
            signal: executionAbort.signal,
          }));
        } catch (error) {
          // 失败必须留可观测记录：否则插件跑挂了平台上什么都查不到。
          await emitLifecycle("worker.plugin.failed", {
            packageId: plugin.packageId,
            version: plugin.version,
            nodeType: plugin.nodeType,
            durationMs: Date.now() - pluginStartedAt,
            code: typeof error === "object" && error !== null && "code" in error ? String(error.code) : "plugin_execution_failed",
            message: error instanceof Error ? error.message.slice(0, 500) : "plugin execution failed",
          });
          throw error;
        }
        assertActive();
        for (const event of pluginTerminalOutcome.events) {
          await emitLifecycle(event.eventType.startsWith("plugin.") ? event.eventType : `plugin.${event.eventType}`, {
            ...record(event.payload),
            pluginSequence: event.sequence,
          });
        }
        terminalResult = pluginWorkerResult(assignment, pluginTerminalOutcome, runtimeSecrets);
        await emitLifecycle("worker.plugin.completed", {
          status: pluginTerminalOutcome.result.status,
          outcome: pluginTerminalOutcome.result.outcome ?? null,
          durationMs: pluginTerminalOutcome.durationMs,
        });
      }
      let projectEnvironment = {
        ...assignment.executionCredentials?.environment,
        ...requestedCredentials,
      };
      await emitPhase("repository.configuration_check", "succeeded");
      assertActive();
      // 智能团队工序不需要代码仓库：在任务目录内直接执行，避免强制 clone。
      const smartTeamTask = assignment.smartTeamAttempt !== undefined;
      if (!pluginTerminalOutcome && !parsedSnapshot.repository && !smartTeamTask) {
        throw workerError("configuration_required", "Linux Worker Agent assignment has no repository configuration");
      }
      if (smartTeamTask && !parsedSnapshot.repository) {
        await emitPhase("repository.configuration_check", "succeeded", { summary: "智能团队工序无需仓库" });
      }
      const preparedWorktree = pluginTerminalOutcome || smartTeamTask
        ? (smartTeamTask ? await (async () => {
            const workspace = await prepareSmartTeamWorkspace(assignment, dependencies.config.stateDirectory);
            // 会话附件落盘：智能员工可直接读文件。
            const written = await writeAssignmentAttachments(assignment, workspace);
            if (written.length > 0) await emitPhase("attachments.ready", "succeeded", { summary: `已写入 ${written.length} 个会话附件` });
            return workspace;
          })() : null)
        : await dependencies.prepareWorktree({
        assertActive,
        onLockAcquired: (renew) => { renewWorktreeLock = renew ?? null; },
        agentRunId: assignment.agentRunId,
        repository: parsedSnapshot.repository!,
        workspaceKey: assignment.loopRunId,
        ...(parsedSnapshot.repository!.taskGit === undefined ? {} : { taskGit: parsedSnapshot.repository!.taskGit }),
        ...(Object.keys(projectEnvironment).length === 0 ? {} : { environment: projectEnvironment }),
        ...(liveSessionConnector && !liveSessionDegraded ? { reportPhase: reportWorktreePhase } : {}),
      });
      if (preparedWorktree === null) {
        if (leaseRevoked) throw leaseRevoked;
      } else if (leaseRevoked) {
        if (typeof preparedWorktree !== "string") await preparedWorktree.cleanup?.();
        throw leaseRevoked;
      } else {
      const cwd = typeof preparedWorktree === "string" ? preparedWorktree : preparedWorktree.cwd;
      if (typeof preparedWorktree !== "string") {
        preparedWorktreeCleanup = preparedWorktree.cleanup ?? null;
        renewWorktreeLock = preparedWorktree.renewLock ?? null;
      }
      if (typeof preparedWorktree !== "string" && preparedWorktree.gitEnvironment) {
        runtimeSecrets = [
          ...runtimeSecrets,
          preparedWorktree.gitEnvironment.HT_GIT_USERNAME ?? "",
          preparedWorktree.gitEnvironment.HT_GIT_TOKEN ?? "",
          preparedWorktree.gitEnvironment.HT_GIT_SECRET ?? "",
          preparedWorktree.gitEnvironment.HT_GIT_PASSWORD ?? "",
        ];
        // The worktree manager stores exact-path trust on the writable state
        // volume. Providers and quality commands must use that same config;
        // otherwise an NFS owner mismatch makes Git reject a valid branch.
        projectEnvironment = { ...projectEnvironment, ...preparedWorktree.gitEnvironment };
      }
      // Prepared Git settings also contain public transport flags ("0", "1"),
      // config paths and author identity. Treat only the actual credentials as
      // secrets; replacing flags corrupts routed business IDs, paths and SHAs.
      const worktreeSyncGit = typeof preparedWorktree === "string"
        ? undefined
        : preparedWorktree.syncGit;
      // 智能团队工序没有仓库快照，跳过 Git 同步约定。
      if (parsedSnapshot.repository?.sync) {
        if (!worktreeSyncGit) {
          throw workerError(
            "git_sync_unavailable",
            "Worker worktree does not support the platform Git synchronization contract",
          );
        }
        await runPhase("git.sync", async () => {
          synchronizedGit = await worktreeSyncGit({
            branch: parsedSnapshot.repository!.sync!.branch,
          });
          if (!synchronizedGit) throw workerError("git_sync_unavailable", "Worker Git synchronization did not run");
          return synchronizedGit;
        }, "正在同步平台规则");
      }
      if (builtInWorkerAction === "worker.git.sync") {
        if (!parsedSnapshot.repository?.sync) {
          throw workerError("configuration_required", "Worker Git sync assignment has no synchronization source");
        }
        terminalResult = {
          agentRunId: assignment.agentRunId,
          loopRunId: assignment.loopRunId,
          loopNodeRunId: assignment.loopNodeRunId,
          loopNodeAttemptId: assignment.loopNodeAttemptId,
          attemptNo: assignment.attemptNo,
          leaseGeneration: assignment.leaseGeneration,
          result: {
            outcome: "success",
            output: redactWorkerPayload({
              ...record(assignment.inputSnapshot),
              action: builtInWorkerAction,
              gitSync: synchronizedGit,
            }, "", 0, runtimeSecrets),
            artifactRefs: [],
            effectReceipts: [],
          },
        };
        await emitLifecycle("worker.stage.completed", { state: "completed", action: builtInWorkerAction });
      } else {
        if (assignment.stagePackageRequired && !assignment.stageRef) {
          throw workerError("stage_package_identity_missing", "Worker assignment requires a pinned Stage Package identity");
        }
        const stagePackage = assignment.stageRef
          ? await loadPinnedStagePackage({ cwd, stageRef: assignment.stageRef, node: assignment.node, runGraphSnapshot: assignment.runGraphSnapshot })
          : null;
        if (stagePackage) await pinRunStagePackage(dependencies.config.stateDirectory, assignment, stagePackage);
        const identityEnvironment = await stageExecutionEnvironment(cwd, assignment);
        projectEnvironment = { ...projectEnvironment, ...identityEnvironment };
        // Claim only Git credentials during preparation. Every other purpose is
        // requested lazily right before the Agent starts so a rotation or
        // revocation between claim and execution fails closed instead of
        // reusing a stale claim-time environment.
        await whileLeased(requestExecutionCredentials(["database", "license", "mcp", "other"]));
        runtimeSecrets = [...runtimeSecrets, ...Object.values(requestedCredentials)];
        projectEnvironment = { ...projectEnvironment, ...requestedCredentials };
        const stagePrompt = stagePackage ? stageExecutionPrompt(assignment, stagePackage) : executionPrompt(assignment);
        const stageOutputSchema = stagePackage?.stage.outputSchema ?? record(assignment.node)?.outputSchema;
        await emitLifecycle("worker.stage.started", { state: "preparing" });
        currentState = "running";
        await heartbeat();
        if (assignment.projectMcp?.servers.length) {
          await emitLifecycle("worker.mcp.configured", {
            serverIds: assignment.projectMcp.servers.map((server) => server.id),
            count: assignment.projectMcp.servers.length,
            transportKinds: [...new Set(assignment.projectMcp.servers.map((server) => server.transport))],
          });
        }

        let finished: { success: boolean; output: unknown } | null = null;
        if (provider === "codex") {
          // Only a session that must expose an attachable TUI needs the WebSocket
          // listener. Every other Worker run keeps the proven stdio transport.
          const server = dependencies.appServer(assignment.liveSession ? { transport: "websocket" } : undefined);
          appServer = server;
          assertActive();
          await server.start({
            cwd,
            codexHome: `${dependencies.config.stateDirectory}/codex/${assignment.memoryScopeKey ?? assignment.agentRunId}`,
            ...(codexRuntime.source === "pvc" ? { executable: codexRuntime.executable } : {}),
            endpoint: modelSnapshot!.endpoint,
            apiKey: executionApiKey,
            model: modelSnapshot!.model,
            reasoningEffort: modelSnapshot!.reasoningEffort,
            sessionId: assignment.agentRunId,
            ...(typeof preparedWorktree === "string" || !preparedWorktree.gitEnvironment
              ? {}
              : { gitEnvironment: preparedWorktree.gitEnvironment }),
            ...(Object.keys(projectEnvironment).length === 0 ? {} : { runtimeEnvironment: projectEnvironment }),
            ...(assignment.checklistMcp ? {
              checklistMcp: {
                url: assignment.checklistMcp.url,
                headers: {
                  "x-worker-pool-session": activeSession.sessionToken,
                  "x-humanthread-worker-pool": activeSession.poolId,
                },
              },
            } : {}),
            ...(assignment.projectMcp?.servers.length ? { projectMcpServers: assignment.projectMcp.servers } : {}),
          });
          assertActive();
          await emitLifecycle("worker.app_server.started", { state: "running" });
          await emitPhase("app_server.start", "succeeded");
          let streamedAssistantMessage = "";
          // The subscription lives for the whole stage and delivers every turn of
          // it. A transient provider failure ends one turn and is followed by
          // another `turn/start` on the same thread, so a promise created once
          // before `thread/start` would have terminated the stage instead of the
          // turn. The resolver slot is rebound per turn.
          let resolveTerminal: ((value: { success: boolean; output: unknown }) => void) | null = null;
          let rejectTerminal: ((error: Error) => void) | null = null;
          let activeTurnId = "";
          let threadId = "";
          const failedManagementCalls = new Set<string>();
          let managementCorrectionSent = false;
          // Some app-server builds answer a subscription before the first
          // `turn/start` returns. The terminal frame still belongs to this stage, so
          // hold the first one until the turn that is waiting for it exists.
          // Later frames are not buffered: a duplicate terminal for a turn that has
          // already ended must not terminate the retry that replaced it.
          let pendingInitialTerminal: { success: boolean; output: unknown } | null = null;
          let stageStartedTurn = false;
          subscription.unsubscribe = server.subscribe((notification) => {
            // Codex rejects unqualified MCP calls before producing an MCP tool
            // item. Observe only explicit management failures; never execute model-supplied
            // names/arguments or retain raw response contents in Worker events.
            if (notification.method === "rawResponseItem/completed") {
              const params = record(notification.params);
              const item = record(params?.item);
              if (leaseRevoked || !resolveTerminal || !activeTurnId
                || params?.threadId !== threadId || params?.turnId !== activeTurnId
                || item?.type !== "function_call_output" || typeof item.call_id !== "string"
                || typeof item.output !== "string"
                || failedManagementCalls.has(item.call_id)) return;
              const checklistUnavailable = /^unsupported call: (?:create_runtime_checklist|update_runtime_checklist)$/.test(item.output);
              const goalMissing = item.output === "cannot update goal because this thread has no goal";
              if (!checklistUnavailable && !goalMissing) return;
              failedManagementCalls.add(item.call_id);
              const failManagementLoop = (): void => {
                const reject = rejectTerminal;
                resolveTerminal = null;
                rejectTerminal = null;
                reject?.(workerError("provider_tool_loop", "管理工具反复调用失败，同线程纠正后仍无法继续。已有工作和门禁结果已保留，请检查执行器工具状态。"));
              };
              if (failedManagementCalls.size >= 3) {
                failManagementLoop();
              } else if (!managementCorrectionSent) {
                managementCorrectionSent = true;
                const expectedTurnId = activeTurnId;
                void (async () => {
                  assertActive();
                  if (!resolveTerminal || activeTurnId !== expectedTurnId) return;
                  await server.request("turn/steer", {
                    threadId, expectedTurnId,
                    input: [{ type: "text", text: withWorkerCommunicationLanguage(
                      goalMissing
                        ? "当前线程没有 Goal，update_goal 已明确失败。不要创建或更新 Goal，也不要重试该调用；本 Stage 通过 HumanThread 检查清单与最终结果跟踪进度。复用已有文件、门禁和收据继续未完成的实际工作；已完成时直接提交真实且符合 Stage schema 的最终 JSON，失败应保留失败及恢复路由，不得补造成功。"
                        : "清单工具调用返回 unsupported call，未执行。仅使用工具列表中 humanthread_checklist 的完整命名空间，不要调用裸函数名；如仍不支持，改用约定的 fenced JSON 清单表示并继续实际工作。不要重复同一失败调用、不要重做已完成步骤；最后提交真实且符合 Stage schema 的结果，清单不是最终结果。", assignment.inputSnapshot) }],
                  });
                  assertActive();
                })().catch(() => {
                  if (!leaseRevoked && activeTurnId === expectedTurnId) failManagementLoop();
                });
              }
              return;
            }
            const completedMessage = completedAssistantMessage(notification, (delta) => {
              streamedAssistantMessage += delta;
            });
            if (completedMessage) {
              finalAssistantMessage = completedMessage;
              streamedAssistantMessage = "";
            }
            const parsed = parseTerminalNotification(notification);
            if (!parsed) return;
            const resolve = resolveTerminal;
            if (!resolve) {
              if (stageStartedTurn) return;
              const fallback = finalAssistantMessage ?? (streamedAssistantMessage.trim() || null);
              pendingInitialTerminal = {
                ...parsed,
                output: parsed.success ? terminalOutput(parsed.output, fallback) : parsed.output,
              };
              return;
            }
            const notificationTurnId = extractId(record(notification.params)?.turn, "id")
              ?? extractId(record(notification.params)?.turn, "turnId")
              ?? (typeof record(notification.params)?.turnId === "string" ? String(record(notification.params)?.turnId) : "");
            // A late duplicate terminal for the previous turn must not end the
            // turn that is currently running.
            if (notificationTurnId && activeTurnId && notificationTurnId !== activeTurnId) return;
            resolveTerminal = null;
            rejectTerminal = null;
            // Relays may finish a turn without a structured result, and some
            // app-server versions only stream assistant deltas before the
            // completed item. Fall back to whichever assistant text arrived.
            const fallback = finalAssistantMessage ?? (streamedAssistantMessage.trim() || null);
            resolve({ ...parsed, output: parsed.success ? terminalOutput(parsed.output, fallback) : parsed.output });
          });
          assertActive();
          const thread = await server.request("thread/start", {
            cwd,
            model: modelSnapshot!.model,
            experimentalRawEvents: true,
            // The Worker container and task worktree are the isolation boundary.
            // Bubblewrap workspace-write cannot create mount namespaces under the
            // Kubernetes security context, so Codex must not try to sandbox again.
            sandbox: "danger-full-access",
            approvalPolicy: "never",
          });
          assertActive();
          threadId = extractId(thread, "threadId") ?? extractId(thread, "thread") ?? "";
          if (!threadId) throw workerError("provider_protocol_error", "Codex app-server did not return a thread ID");
          // memory 必须在这个 thread 上打开：否则重跑继承上下文的承诺就是空的。
          await enableThreadMemory({ request: (method, params) => { assertActive(); return server.request(method, params); }, threadId });
          if (assignment.memoryScopeSource === "agent_run") {
            // 没有 task/loop 版本/项目可归属时才退到 agentRun，这时目录无法跨重跑复用。
            dependencies.onWorkerNotice?.({
              event: "worker.memory.scope_fallback",
              state: "running",
              source: "agent_run",
              version: null,
            });
          }
          if (assignment.liveSession && dependencies.onLiveSession) {
            await emitPhase("tui.attach", "running");
            liveSessionHandle = await dependencies.onLiveSession({
              assignment: { ...assignment, liveSession: { ...assignment.liveSession } },
              provider,
              appServer: server,
              threadId,
              cwd,
              codexHome: `${dependencies.config.stateDirectory}/codex/${assignment.memoryScopeKey ?? assignment.agentRunId}`,
              environment: projectEnvironment,
              connector: liveSessionConnector,
            }) ?? null;
            await emitPhase("tui.attach", "succeeded");
          }
          const providerTurnFailure = (output: unknown): Error & { code: string } => {
            const failurePayload = record(output);
            const providerError = record(failurePayload?.error) ?? failurePayload;
            const failureMessage = typeof failurePayload?.message === "string"
              ? failurePayload.message
              : typeof failurePayload?.error === "string"
              ? failurePayload.error
              : "Codex app-server reported a failed turn";
            const failure = workerError("provider_error", String(redactWorkerPayload(failureMessage, "", 0, runtimeSecrets)).slice(0, 4_000));
            if (providerError) {
              Object.assign(failure, {
                providerDiagnostic: {
                  ...(typeof providerError.code === "string" ? { code: providerError.code } : {}),
                  ...(typeof providerError.httpStatus === "number" ? { httpStatus: providerError.httpStatus } : {}),
                  ...(typeof providerError.type === "string" ? { type: providerError.type } : {}),
                  ...(typeof providerError.requestId === "string" ? { requestId: providerError.requestId } : {}),
                  ...(typeof providerError.message === "string" ? { message: providerError.message } : {}),
                  ...(typeof providerError.retryAfterMs === "number" ? { retryAfterMs: providerError.retryAfterMs } : {}),
                },
              });
            }
            return failure;
          };
          let checklistContinuationUsed = false;
          const checklistUpdateContinuations = new Set<string>();
          let continueChecklist = false;
          let resultContinuationUsed = false;
          let continueResult = false;
          let transientFailureRetries = 0;
          // 多轮执行：负责人规划 → 逐角色 → 汇总。每轮独立产出，分别回传。
          const plannedTurns = assignment.smartTeamAttempt?.turns ?? [];
          const multiTurn = plannedTurns.length > 0;
          const turnOutcomes: Array<{ turn: (typeof plannedTurns)[number]; success: boolean; output: string; failureReason?: string }> = [];
          let currentPrompt = stagePrompt;
          let turnIndex = 0;
          for (let turnAttempt = 0; ; turnAttempt += 1) {
            streamedAssistantMessage = "";
            finalAssistantMessage = null;
            resolveTerminal = null;
            rejectTerminal = null;
            activeTurnId = "";
            await emitPhase("codex.turn", "running", turnAttempt === 0 ? {} : {
              summary: `上游临时故障，正在自动继续（第 ${turnAttempt + 1} 次尝试）`,
            });
            let turnFailure: unknown = null;
            try {
              assertActive();
              const startedTurn = await server.request("turn/start", {
                threadId,
                // The first turn carries the stage prompt. A retry continues the
                // same thread, so replaying the prompt would restart finished work.
                input: [{
                  type: "text",
                  text: continueResult
                    ? withWorkerCommunicationLanguage("上次最终 Stage 结构化结果缺失，或 JSON 被截断/混入错误 Markdown，尚未作为成功结果接受。请在当前线程仅补输出一个完整、紧凑且满足 Stage schema 的 JSON 对象，不要附加检查清单或说明。复用当前线程已有的真实工具结果、收据和检查点；不要调用工具，不要重新规划、重复执行动作、重复询问确认或创建提交。真实失败必须返回 FAILED 及真实原因和恢复路由，不得把阻塞改写为 SUCCESS，不得补造缺失证据。", assignment.inputSnapshot)
                    : continueChecklist
                    ? withWorkerCommunicationLanguage("工作清单进度已收到，它不是本 Stage 的最终结果。请在当前线程继续尚未完成的实际工作，复用已有工具结果、收据和文件，不要重做已完成步骤。不要重复输出清单或仅报告计划；最终输出必须满足 Stage schema，真实失败应明确返回失败及恢复路由，不得补造成功。", assignment.inputSnapshot)
                    : turnAttempt === 0
                    ? currentPrompt
                    : withWorkerCommunicationLanguage(transientContinuationPrompt({
                      attemptNo: turnAttempt,
                      reason: (() => {
                        const diagnostic = providerDiagnosticOf(turnFailure);
                        const message = diagnostic?.message ?? diagnostic?.code;
                        return typeof message === "string" ? message.slice(0, 512) : null;
                      })(),
                    }), assignment.inputSnapshot),
                }],
                cwd,
                model: modelSnapshot!.model,
                effort: modelSnapshot!.reasoningEffort,
                // App-server v2 applies the execution policy at turn start. The
                // Kubernetes Worker container is the isolation boundary, so avoid a
                // nested bubblewrap sandbox that cannot create mount namespaces.
                sandboxPolicy: { type: "dangerFullAccess" },
                approvalPolicy: "never",
              });
              // The page callback steers this exact turn; without it the provider
              // rejects the steer and the interaction could never resume.
              assertActive();
              activeTurnId = extractId(startedTurn, "turnId") ?? extractId(startedTurn, "turn") ?? "";
              if (activeTurnId) liveSessionHandle?.setActiveTurnId?.(activeTurnId);
              const turnTerminal = new Promise<{ success: boolean; output: unknown }>((resolve, reject) => {
                const buffered = pendingInitialTerminal;
                if (buffered) {
                  pendingInitialTerminal = null;
                  resolve(buffered);
                  return;
                }
                resolveTerminal = resolve;
                rejectTerminal = reject;
              });
              stageStartedTurn = true;
              const result = await whileLeased(turnTerminal);
              await emitPhase("codex.turn", result.success ? "succeeded" : "failed", {
                code: result.success ? null : "provider_turn_failed",
              });
              if (dependencies.api.currentSequence) {
                nextEventSequence = Math.max(nextEventSequence, await dependencies.api.currentSequence(activeSession, assignment));
              }
              if (result.success) {
                const resultRepairCode = isTruncatedStageResult(result.output) ? "stage_result_truncated"
                  : isMalformedStageResult(result.output) ? "stage_result_malformed"
                  : isMissingStageResult(result.output) ? "stage_result_missing" : null;
                if (stageOutputSchema !== undefined && !resultContinuationUsed && resultRepairCode) {
                  // Repair only the serialization on the current thread. All
                  // schema, identity, quality and checkpoint gates still apply.
                  resultContinuationUsed = true;
                  continueResult = true;
                  continueChecklist = false;
                  await emitLifecycle("worker.stage.result_repairing", { state: "running", code: resultRepairCode });
                  continue;
                }
                const stageCandidates: unknown[] = [result.output];
                if (typeof result.output === "string") {
                  try { stageCandidates.push(JSON.parse(result.output)); } catch { /* May be fenced. */ }
                  for (const match of result.output.matchAll(/```(?:json)?\s*([\s\S]*?)```/giu)) {
                    try { stageCandidates.push(JSON.parse(match[1]!)); } catch { /* Not structured JSON. */ }
                  }
                }
                const hasStageResult = stageCandidates.some((candidate) => typeof record(candidate)?.status === "string");
                const updates = typeof result.output === "string" ? parseRuntimeChecklistUpdatesMessage(result.output) : null;
                const updatesKey = updates ? JSON.stringify(updates) : null;
                if (!resultContinuationUsed && !hasStageResult && updatesKey
                  && checklistUpdateContinuations.size < 3 && !checklistUpdateContinuations.has(updatesKey)) {
                  checklistUpdateContinuations.add(updatesKey);
                  continueChecklist = true;
                  continue;
                }
                // Some providers end the initial turn immediately after the
                // required checklist. Preserve the thread and lease for one
                // continuation; this is neither Stage success nor an
                // authoritative checklist update. Repeated/other malformed
                // results still fail the normal output validation.
                if (!resultContinuationUsed && !hasStageResult && !updates && !checklistContinuationUsed
                  && typeof result.output === "string"
                  && parseRuntimeChecklistMessage(result.output) !== null) {
                  checklistContinuationUsed = true;
                  continueChecklist = true;
                  continue;
                }
                if (multiTurn) {
                  // 记录本轮产出，进入下一轮；单轮失败不终止整体编排。
                  const planned = plannedTurns[turnIndex]!;
                  const text = typeof result.output === "string"
                    ? result.output
                    : result.output === null || result.output === undefined ? "" : JSON.stringify(result.output);
                  turnOutcomes.push({
                    turn: planned, success: result.success, output: text,
                    ...(result.success ? {} : { failureReason: text.slice(0, 200) || "执行失败" }),
                  });
                  await emitLifecycle("worker.stage.turn_completed", {
                    state: result.success ? "completed" : "failed",
                    turnId: planned.id, turnKind: planned.kind, turnIndex,
                  });
                  turnIndex += 1;
                  if (turnIndex < plannedTurns.length) {
                    currentPrompt = plannedTurns[turnIndex]!.prompt;
                    continue;
                  }
                  // 所有轮次完成：把各轮产出汇总为最终结果。
                  finished = { success: true, output: summarizeMultiTurn(plannedTurns, turnOutcomes) };
                  break;
                }
                finished = result;
                break;
              }
              continueChecklist = false;
              turnFailure = providerTurnFailure(result.output);
            } catch (error) {
              turnFailure = error;
            }
            if (!isTransientProviderFailure(turnFailure)) throw turnFailure;
            // A rate limit or an unavailable upstream is not a stage failure while
            // the retry budget lasts: the thread, its memory and the worktree are
            // all still valid, so the stage is re-driven instead of asking a human.
            if (transientFailureRetries >= transientTurnRetryMax) {
              const failure = turnFailure as Error & { code: string; providerDiagnostic?: Record<string, unknown> };
              const message = failure.message;
              failure.code = transientProviderFailureCode(turnFailure);
              failure.message = `${message}（Worker 已自动继续 ${transientFailureRetries} 次仍未恢复）`;
              failure.providerDiagnostic = {
                ...(providerDiagnosticOf(turnFailure) ?? {}),
                transientRetriesExhausted: transientFailureRetries,
              };
              throw failure;
            }
            const diagnostic = providerDiagnosticOf(turnFailure);
            const retryDelayMs = computeTransientTurnRetryDelayMs({
              baseDelayMs: transientTurnRetryDelayMs,
              retryIndex: transientFailureRetries,
              requestedDelayMs: providerRetryAfterMs(diagnostic),
            });
            await emitLifecycle("worker.turn.retrying", {
              state: "running",
              attemptNo: turnAttempt + 1,
              nextAttemptNo: turnAttempt + 2,
              retryDelayMs,
              httpStatus: typeof diagnostic?.httpStatus === "number" ? diagnostic.httpStatus : null,
              code: typeof diagnostic?.code === "string" ? diagnostic.code : null,
              type: typeof diagnostic?.type === "string" ? diagnostic.type : null,
              summary: typeof diagnostic?.message === "string" ? diagnostic.message.slice(0, 512) : null,
            });
            await whileLeased(sleep(retryDelayMs));
            transientFailureRetries += 1;
            assertActive();
          }
          if (!finished) {
            throw workerError("provider_protocol_error", "Codex turn retry loop ended without a terminal result");
          }
        } else {
          finished = await runProviderHarnessTurn(provider, {
            assertActive, whileLeased,
            dependencies,
            cwd,
            model: modelSnapshot!.model,
            environment: projectEnvironment,
            apiKey: executionApiKey,
            ...(assignment.checklistMcp ? {
              checklistMcp: {
                url: assignment.checklistMcp.url,
                headers: {
                  "x-worker-pool-session": activeSession.sessionToken,
                  "x-humanthread-worker-pool": activeSession.poolId,
                },
              },
            } : {}),
            prompt: stagePrompt,
            communicationContext: assignment.inputSnapshot,
            ...(checkpointProviderSessionId(assignment.checkpointSnapshot)
              ? { resumeSessionId: checkpointProviderSessionId(assignment.checkpointSnapshot)! }
              : {}),
            requestedSessionId: assignment.agentRunId,
            ...((stageOutputSchema ?? checkpointOutputSchema(assignment.checkpointSnapshot, assignment.node)) === undefined
              ? {}
              : {
                  structuredOutputSchema: stageOutputSchema ?? checkpointOutputSchema(
                    assignment.checkpointSnapshot,
                    assignment.node,
                  ),
                }),
            transientRetryMax: transientTurnRetryMax,
            transientRetryDelayMs: transientTurnRetryDelayMs,
            runtimeSecrets,
            emitLifecycle,
            emitPhase,
            onHarness(harness) {
              providerHarness = harness;
            },
            ...(assignment.liveSession && liveSessionConnector && dependencies.liveSessionJournal ? {
              liveSession: {
                sessionId: assignment.liveSession.sessionId,
                journal: dependencies.liveSessionJournal,
                connector: liveSessionConnector,
              },
              onLiveSession(handle) {
                providerLiveSession = handle;
              },
            } : {}),
          });
        }
        assertActive();
        if (finished.output === null || finished.output === undefined) {
          throw workerError(
            "empty_terminal_result",
            `${provider} completed without a terminal result or final assistant message`,
          );
        }
        if (stageOutputSchema !== undefined) finished.output = structuredStageResult(finished.output);
        const declaredFailure = declaredStageFailure(finished.output);
        if (declaredFailure) throw stageFailureError(declaredFailure);
        assertStageOutput(finished.output, stageOutputSchema);
        if (stagePackage && assignment.stageRef) {
          // Gate subprocesses are part of this assignment and need the same
          // model access as tools launched by its Codex process. Keep this
          // execution-scoped; never mutate ambient process.env or persist keys.
          const gateEnvironment = provider === "codex" ? {
            ...projectEnvironment, OPENAI_BASE_URL: modelSnapshot!.endpoint,
            OPENAI_API_KEY: executionApiKey, CODEX_MODEL: modelSnapshot!.model,
          } : projectEnvironment;
          await assertStageQualityGate({ cwd, stage: stagePackage.stage, output: finished.output, environment: gateEnvironment, assertActive });
          assertActive();
          const currentPackage = await loadPinnedStagePackage({ cwd, stageRef: assignment.stageRef, node: assignment.node, runGraphSnapshot: assignment.runGraphSnapshot });
          if (currentPackage.stage.fingerprint !== stagePackage.stage.fingerprint
            || currentPackage.resources.fingerprint !== stagePackage.resources.fingerprint) {
            throw workerError("stage_package_changed", "Stage execution package changed during the provider turn");
          }
          assertActive();
          await assertStageCheckpoint(cwd, finished.output, assignment, projectEnvironment);
          await stageExecutionEnvironment(cwd, assignment);
        }
        // Preparation and analysis stages may need a repository but have no
        // delivery obligation. Do not push a branch merely to collect evidence:
        // an older task worktree can legitimately be behind the remote branch.
        assertActive();
        const deliveryEvidence = !parsedSnapshot.deliveryPolicy.requireGitDelivery || typeof preparedWorktree === "string"
          ? null
          : await preparedWorktree.inspectDelivery?.() ?? null;
        assertActive();
        const deliveryError = deliveryFailure(deliveryEvidence, parsedSnapshot.deliveryPolicy.requireGitDelivery);
        if (deliveryError) throw deliveryError;
        const reviewArtifacts = await uploadReviewArtifacts(activeSession, assignment, cwd, {
          assertActive,
          ...(dependencies.collectReviewArtifacts ? { collectReviewArtifacts: dependencies.collectReviewArtifacts } : {}),
          ...(dependencies.api.uploadArtifact ? { uploadArtifact: dependencies.api.uploadArtifact } : {}),
        }, declaredReviewArtifactPaths(finished.output));
        assertActive();
        if (reviewArtifacts.failures.length > 0) {
          await emitLifecycle("worker.review_artifact.degraded", {
            state: "degraded",
            failures: reviewArtifacts.failures,
          });
        }
        terminalResult = {
          agentRunId: assignment.agentRunId,
          loopRunId: assignment.loopRunId,
          loopNodeRunId: assignment.loopNodeRunId,
          loopNodeAttemptId: assignment.loopNodeAttemptId,
          attemptNo: assignment.attemptNo,
          leaseGeneration: assignment.leaseGeneration,
          result: {
            outcome: "success",
            output: redactWorkerPayload({
              ...(provider === "codex" ? { appServer: finished.output } : { provider: finished.output }),
              delivery: {
                required: parsedSnapshot.deliveryPolicy.requireGitDelivery,
                evidence: deliveryEvidence,
              },
            }, "", 0, runtimeSecrets),
            artifactRefs: reviewArtifacts.artifactRefs,
            effectReceipts: [],
          },
        };
        await emitLifecycle("worker.stage.completed", { state: "completed" });
      }
      }
    } catch (error) {
      executionError = error;
      terminalResult = failureResult(assignment, error, now, runtimeSecrets);
      dependencies.onExecutionFailure?.({
        agentRunId: assignment.agentRunId,
        code: terminalResult.result.failure?.code ?? "worker_execution_failed",
        summary: terminalResult.result.failure?.summary ?? "Linux Worker execution failed",
      });
      await emitLifecycle("worker.stage.failed", {
        state: "failed",
        code: terminalResult.result.failure?.code ?? "worker_execution_failed",
      });
    } finally {
      await emitLifecycle("worker.cleanup.started", { state: "cleaning" });
      await emitPhase("cleanup", "running");
      /*
       * Keep heartbeating until the terminal result has been accepted or
       * durably queued. Cleanup can be slow, and a result retry that starts
       * just after cleanup must not race an already-expired lease.
       */
      subscription.unsubscribe?.();
      await providerLiveSession?.close().catch(() => undefined);
      await liveSessionHandle?.close?.().catch(() => undefined);
      let stateSaveFailed = false;
      try { await appServer?.stop(); } catch (error) {
        stateSaveFailed = true;
        executionError = error;
        terminalResult = failureResult(assignment, error, now, runtimeSecrets);
      }
      const harnessToStop = providerHarness as WorkerProviderHarness | null;
      await harnessToStop?.stop().catch(() => undefined);
      renewWorktreeLock = null;
      await preparedWorktreeCleanup?.().catch(() => undefined);
      if (lockTimer) clearInterval(lockTimer);
      if (resourcesReserved) {
        if (parsedSnapshot?.resources.gpu) activeGpu -= 1;
        if (parsedSnapshot?.resources.unityBuild) activeUnityBuilds -= 1;
      }
      await emitLifecycle("worker.cleanup.completed", { state: "cleaned" });
      await emitPhase("cleanup", stateSaveFailed ? "failed" : "succeeded");
      await liveSessionConnector?.close().catch(() => undefined);
      if (terminalResult) {
        try {
          if (hasUndeliveredEvents) {
            await dependencies.outbox.enqueue({ type: "result", payload: { result: terminalResult } });
          } else await sendResult(activeSession, terminalResult);
        } catch (error) {
          // A normal delivery rejection is already durable in the outbox and
          // does not reach here. Reaching here means the outbox itself failed,
          // so the Worker must expose that unrecoverable local state failure.
          if (!executionError) {
            const code = error && typeof error === "object" && typeof Reflect.get(error, "code") === "string"
              ? String(Reflect.get(error, "code"))
              : "worker_outbox_unavailable";
            dependencies.onExecutionFailure?.({
              agentRunId: assignment.agentRunId,
              code,
              summary: error instanceof Error ? error.message : "Worker cannot durably store its terminal result",
            });
          }
          executionError ??= error;
        }
      }
      if (heartbeatTimer) clearInterval(heartbeatTimer);
    }
    if (executionError) throw executionError;
  };

  return {
    async tick() {
      if (draining) return;
      if (now().getTime() < retryAfterMs) return;
      try {
        if (!session) {
          await registerSession();
        }
        const activeSession = session;
        if (!activeSession) throw workerError("provider_transport_error", "Worker pool session is unavailable");
        const outboxDelivered = await replayOutbox(activeSession);
        if (!outboxDelivered) {
          // Keep the current lease alive through the outbox replay path and
          // do not claim another task while terminal evidence is unacked.
          currentState = "running";
          return;
        }
        consecutiveTransportFailures = 0;
        retryAfterMs = 0;
        currentState = "idle";
        if (active.size >= dependencies.config.requestedConcurrency) return;
        const claimed = await dependencies.api.claim(activeSession);
        if (draining) return;
        if (!claimed.assignment && claimed.liveSession) {
          const execution = executeDirectLiveSession(activeSession, claimed.liveSession);
          active.add(execution);
          void execution.catch(() => { currentState = "degraded"; }).finally(() => {
            active.delete(execution);
            if (active.size === 0 && currentState !== "degraded") currentState = draining ? "draining" : "idle";
          });
          return;
        }
        if (!claimed.assignment) return;
        if (isWorkerValidationAssignment(claimed.assignment)) {
          if (!dependencies.api.acknowledgeValidationChallenge) {
            throw workerError("executor_not_configured", "当前 Worker 不支持无副作用 claim 校验，请更新 Worker 镜像");
          }
          await dependencies.api.acknowledgeValidationChallenge(activeSession, claimed.assignment);
          return;
        }
        currentState = "claimed";
        const assignment = claimed.assignment as LinuxWorkerAssignment;
        const execution = execute(activeSession, assignment);
        active.add(execution);
        void execution.catch((error: unknown) => {
          // 执行失败必须留出可诊断的结构化原因，否则只剩 degraded 状态。
          currentState = "degraded";
          dependencies.onExecutionFailure?.({
            agentRunId: assignment.agentRunId,
            code: error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "worker_execution_failed",
            summary: error instanceof Error ? error.message.slice(0, 512) : "Worker assignment failed",
          });
        }).finally(() => {
          active.delete(execution);
          // Do not erase a terminal local failure (for example, an unavailable
          // outbox) simply because its execution promise settled. Recovery
          // requires an operator-visible degraded state rather than a false
          // idle readiness signal.
          if (active.size === 0 && currentState !== "degraded") currentState = draining ? "draining" : "idle";
        });
      } catch (error) {
        const code = error && typeof error === "object" ? Reflect.get(error, "code") : null;
        if (code === "worker_pool_unauthorized") {
          session = null;
          consecutiveTransportFailures = 0;
          retryAfterMs = 0;
        } else {
          consecutiveTransportFailures = Math.min(consecutiveTransportFailures + 1, 8);
          retryAfterMs = now().getTime() + Math.min(60_000, 1_000 * (2 ** (consecutiveTransportFailures - 1)));
        }
        currentState = "degraded";
        // 轮询失败必须带出结构化原因，否则线上只剩一个 degraded 状态。
        dependencies.onWorkerNotice?.({
          event: "worker.tick.failed",
          state: "degraded",
          code: code === null ? "worker_tick_failed" : String(code),
          profile: error instanceof Error ? error.message.slice(0, 512) : "Worker tick failed",
        });
      }
    },
    async drain() {
      draining = true;
      currentState = "draining";
      await Promise.allSettled([...active]);
    },
    state() { return currentState; },
  };
}
