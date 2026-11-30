import { createHash } from "node:crypto";

import { TUI_PAGE_ATTEMPT_KEY_SENTINEL, assertCanReadProject, prisma } from "@humanthread/db";

export interface TuiPageInteractionRegistration {
  interactionId: string;
  publicPath: string;
  status: "open" | "submitted";
}

export interface TuiPageInteractionAuthorization {
  interactionId: string;
  projectId: string;
  title: string;
  /**
   * Terminal states drive the browser copy: an expired interaction must say the
   * execution is being retried, a submitted one must say it is continuing.
   */
  status: "open" | "expired" | "submitted";
  canSubmit: boolean;
  submissionPending?: boolean;
  reviewCommandId?: string;
  /**
   * LiveSession that carries the Worker-hosted page. The platform attaches to
   * this session as a viewer and proxies the Worker's HTML and assets itself,
   * so the member's browser only ever talks to the platform origin.
   */
  liveSessionId: string | null;
  /** Logical entry the Worker must serve for this interaction. */
  entryPath: string;
}

/** Authenticated platform metadata, never taken from browser answers. */
export interface TuiPageSubmissionReceipt {
  actorUserId: string;
  submittedAt: string;
  submissionDigest: string;
}

export interface TuiPageInteractionSubmissionResult {
  status: "pending_delivery" | "submitted";
  submissionId: string;
}

/**
 * Upper bound for the payload handed back to the waiting TUI. The body is held
 * through consumption and ACK recovery until the next review revision;
 * an oversized answer set is rejected instead of persisted.
 */
const MAX_SUBMISSION_PAYLOAD_BYTES = 64 * 1024;

/**
 * Bound for one `await_tui_page_interaction` call. The platform returns
 * `pending` well inside the Agent client's own tool timeout so the wait is
 * re-entered instead of failing the turn. The Attempt, lease and Worker slot
 * are never timed out by this bound.
 */
export const TUI_PAGE_AWAIT_WINDOW_MS = 240_000;

/**
 * Attempt key for page interactions: `md5(loopNodeAttempt.id)`. The id is the
 * only authority for "which Attempt owns this page", so a retried Attempt can
 * never inherit the previous Attempt's link.
 */
export function attemptKeyOf(loopNodeAttemptId: string): string {
  return createHash("md5").update(loopNodeAttemptId).digest("hex");
}

export { TUI_PAGE_ATTEMPT_KEY_SENTINEL };

export function tuiPageInteractionId(input: {
  loopNodeRunId: string;
  activationNo: number;
  attemptKey: string;
}): string {
  return createHash("md5")
    .update([
      "tui-page-interaction",
      input.loopNodeRunId,
      String(input.activationNo),
      input.attemptKey,
    ].join("\0"))
    .digest("hex");
}

export function publicTuiPagePath(interactionId: string): string {
  return `/loop-interactions/${interactionId}`;
}

export function assertTuiPageInteractionId(value: string): string {
  if (!/^[a-f0-9]{32}$/u.test(value)) {
    throw Object.assign(new Error("TUI page interaction id is invalid"), { code: "not_found" });
  }
  return value;
}

function policyRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function titleOf(policy: Record<string, unknown>): string {
  return typeof policy.title === "string" ? policy.title : "页面交互";
}

/**
 * Registers page-interaction metadata bound to one live Worker attempt. The
 * HTML body never reaches the platform; only the logical entry digest and
 * asset digest are persisted so the proxy can be bound to exactly one page.
 */
export async function registerTuiPageInteraction(input: {
  agentRunId: string;
  commandId: string;
  title: string;
  entryPath: string;
  assetDigest: string;
  /**
   * Claimed Attempt key. Callers do not have to send it: the platform always
   * derives the key from the Attempt row it validates. When it is sent it is
   * checked against that row, so a stale caller cannot bind the page to the
   * wrong Attempt.
   */
  attemptKey?: string;
}): Promise<TuiPageInteractionRegistration> {
  if (!input.agentRunId.trim() || !input.commandId.trim() || !input.title.trim()) {
    throw Object.assign(new Error("TUI page interaction registration is invalid"), { code: "validation_failed" });
  }
  if (!/^[a-f0-9]{64}$/u.test(input.assetDigest) || !input.entryPath.trim() || input.entryPath.length > 512) {
    throw Object.assign(new Error("TUI page interaction page reference is invalid"), { code: "validation_failed" });
  }
  const run = await prisma.agentRun.findUnique({
    where: { id: input.agentRunId },
    select: {
      id: true,
      projectId: true,
      loopRunId: true,
      loopNodeRunId: true,
      status: true,
      loopNodeAttempt: { select: { id: true } },
      loopNodeRun: {
        select: {
          id: true,
          activationNo: true,
          waitingReason: true,
          loopRun: { select: { id: true, projectId: true, taskId: true, status: true } },
        },
      },
    },
  });
  if (
    !run
    || !run.projectId
    || !run.loopRunId
    || !run.loopNodeRunId
    || !run.loopNodeRun
    || !run.loopNodeAttempt
    || run.loopNodeRun.loopRun.id !== run.loopRunId
    || !["running", "waiting"].includes(run.loopNodeRun.loopRun.status)
  ) throw Object.assign(new Error("TUI page interaction AgentRun is unavailable"), { code: "stale_lease" });

  const attemptKey = attemptKeyOf(run.loopNodeAttempt.id);
  if (input.attemptKey !== undefined && input.attemptKey !== attemptKey) {
    throw Object.assign(new Error("TUI page interaction Attempt is stale"), { code: "stale_lease" });
  }
  const interactionId = tuiPageInteractionId({
    loopNodeRunId: run.loopNodeRunId,
    activationNo: run.loopNodeRun.activationNo,
    attemptKey,
  });
  const alreadyWaiting = run.loopNodeRun.loopRun.status === "waiting";
  if (alreadyWaiting && (run.status !== "waiting_tui_interaction" || run.loopNodeRun.waitingReason !== `tui_page_interaction:${interactionId}`)) {
    throw Object.assign(new Error("Page Attempt is not active"), {code: "stale_lease"});
  }
  // Opening is idempotent per Attempt: the Worker may retry after a rejected
  // state transition, and a retry must hand back the same interaction instead
  // of failing on the row the same Attempt already created. A new Attempt
  // derives a different id and therefore gets its own link.
  const existing = await prisma.workflowInteraction.findUnique({
    where: { id: interactionId },
    select: { id: true, kind: true, status: true, loopNodeRunId: true, version: true, policySnapshot: true },
  });
  if (existing) {
    if (existing.kind !== "tui_page_interaction" || existing.loopNodeRunId !== run.loopNodeRunId) {
      // 派生出的身份被别人占用：这是身份冲突，不是调用方过期。
      throw Object.assign(new Error("TUI page interaction identity is unavailable"), {
        code: "tui_page_identity_conflict",
      });
    }
    const previous = policyRecord(existing.policySnapshot);
    if (existing.status === "open" && (
      previous.commandId !== input.commandId
      || (typeof previous.entryPath === "string" && previous.entryPath !== input.entryPath)
      || (typeof previous.assetDigest === "string" && previous.assetDigest !== input.assetDigest)
    )) {
      throw Object.assign(new Error("A different page review is already registered"), {code: "tui_page_conflict"});
    }
    const commandDigest = createHash("sha256").update(input.commandId).digest("hex");
    const completedCommandDigests = Array.isArray(previous.completedCommandDigests)
      ? previous.completedCommandDigests.filter((value): value is string => typeof value === "string") : [];
    if (previous.commandId !== input.commandId && completedCommandDigests.includes(commandDigest)) {
      throw Object.assign(new Error("An older page review cannot replace the latest answer"), {code: "tui_page_conflict"});
    }
    if (alreadyWaiting && (existing.status !== "open" || previous.commandId !== input.commandId)) {
      throw Object.assign(new Error("Page review already waiting"), {code: "tui_page_conflict"});
    }
    // A new plan revision stays in the same leased Attempt. The command id
    // identifies the review round; retrying the old command cannot erase its
    // submission. CAS prevents concurrent revisions from overwriting a wait.
    if (existing.status === "submitted" && previous.commandId !== input.commandId) {
      const reopened = await prisma.workflowInteraction.updateMany({
        where: { id: existing.id, status: "submitted", version: existing.version },
        data: {
          status: "open",
          closedAt: null,
          version: { increment: 1 },
          policySnapshot: {
            title: input.title,
            entryPath: input.entryPath,
            entryPathDigest: createHash("sha256").update(input.entryPath).digest("hex"),
            assetDigest: input.assetDigest,
            commandId: input.commandId,
            completedCommandDigests: [...new Set([
              ...completedCommandDigests,
              ...(typeof previous.commandId === "string" ? [createHash("sha256").update(previous.commandId).digest("hex")] : []),
            ])],
            submissionStatus: "open",
          },
        },
      });
      if (reopened.count !== 1) throw Object.assign(new Error("Page review changed"), { code: "tui_page_conflict" });
    }
    return {
      interactionId: existing.id,
      publicPath: publicTuiPagePath(existing.id),
      status: existing.status === "submitted" && previous.commandId === input.commandId ? "submitted" as const : "open" as const,
    };
  }
  if (alreadyWaiting) throw Object.assign(new Error("Waiting page unavailable"), {code: "stale_lease"});
  try {
    await prisma.workflowInteraction.create({
      data: {
        id: interactionId,
        projectId: run.projectId,
        taskId: run.loopNodeRun.loopRun.taskId,
        loopRunId: run.loopRunId,
        loopNodeRunId: run.loopNodeRunId,
        activationNo: run.loopNodeRun.activationNo,
        attemptKey,
        kind: "tui_page_interaction",
        status: "open",
        version: 1,
        policySnapshot: {
          title: input.title,
          entryPath: input.entryPath,
          entryPathDigest: createHash("sha256").update(input.entryPath).digest("hex"),
          assetDigest: input.assetDigest,
          commandId: input.commandId,
          submissionStatus: "open",
        },
        createdAt: new Date(),
      },
    });
  } catch {
    // Two concurrent opens race on the derived id; the loser resolves to the
    // winner instead of surfacing a raw persistence error to the Agent.
    const raced = await prisma.workflowInteraction.findUnique({
      where: { id: interactionId },
      select: { id: true, kind: true, loopNodeRunId: true, status: true, policySnapshot: true },
    });
    if (!raced || raced.kind !== "tui_page_interaction" || raced.loopNodeRunId !== run.loopNodeRunId) {
      // 连对手写下的那一行都读不到时也不能把 P2002 原文抛给模型：给出结构化
      // 冲突码，让工具层能明确告诉 Agent「这次打开没成功」。
      throw Object.assign(new Error("TUI page interaction registration conflicted"), {
        code: "tui_page_conflict",
      });
    }
    const winner = policyRecord(raced.policySnapshot);
    if (raced.status !== "open" || winner.commandId !== input.commandId
      || winner.entryPath !== input.entryPath || winner.assetDigest !== input.assetDigest) {
      throw Object.assign(new Error("A different page review won registration"), {code: "tui_page_conflict"});
    }
  }
  return { interactionId, publicPath: publicTuiPagePath(interactionId), status: "open" };
}

/**
 * Authorizes one official-site page read. Anonymous callers fail before any
 * lookup; non-members get the same null result as a missing interaction so the
 * URL cannot be used to probe whether an interaction exists.
 */
export async function readAuthorizedTuiPageInteraction(input: {
  interactionId: string;
  userId: string;
}): Promise<TuiPageInteractionAuthorization | null> {
  if (!input.userId.trim()) throw Object.assign(new Error("Authentication is required"), { code: "unauthorized" });
  const interaction = await prisma.workflowInteraction.findUnique({
    where: { id: assertTuiPageInteractionId(input.interactionId) },
    include: { messages: false },
  });
  if (!interaction || interaction.kind !== "tui_page_interaction") return null;
  try {
    await assertCanReadProject({ userId: input.userId, projectId: interaction.projectId });
  } catch {
    return null;
  }
  const policy = policyRecord(interaction.policySnapshot);
  return {
    interactionId: interaction.id,
    projectId: interaction.projectId,
    title: titleOf(policy),
    status: interaction.status === "expired" || interaction.status === "submitted"
      ? interaction.status
      : "open",
    canSubmit: interaction.status === "open",
    submissionPending: policy.submissionStatus === "pending_delivery",
    ...(typeof policy.commandId === "string" ? { reviewCommandId: policy.commandId } : {}),
    liveSessionId: await resolveInteractionLiveSessionId(interaction.loopNodeRunId),
    entryPath: typeof policy.entryPath === "string" ? policy.entryPath : "pages/index.html",
  };
}

async function resolveInteractionLiveSessionId(loopNodeRunId: string): Promise<string | null> {
  const session = await prisma.liveSession.findFirst({
    where: {
      loopNodeRunId,
      status: { in: ["starting", "running", "detached"] },
      expiresAt: { gt: new Date() },
    },
    orderBy: [{ leaseGeneration: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    select: { id: true },
  });
  return session?.id ?? null;
}

/**
 * Records one human submission. The platform does not resume the Loop here:
 * the TUI still has to accept the callback, so the first submission stays
 * pending_delivery until the Worker acknowledges it.
 */
export async function submitTuiPageInteraction(input: {
  interactionId: string;
  userId: string;
  submissionId: string;
  answers: Record<string, string[]>;
  body: string;
  reviewCommandId?: string;
}): Promise<TuiPageInteractionSubmissionResult> {
  if (!input.userId.trim()) throw Object.assign(new Error("Authentication is required"), { code: "unauthorized" });
  if (!input.submissionId.trim() || input.submissionId.length > 128) {
    throw Object.assign(new Error("Submission id is invalid"), { code: "validation_failed" });
  }
  const authorized = await readAuthorizedTuiPageInteraction(input);
  if (!authorized) throw Object.assign(new Error("Interaction not found"), { code: "not_found" });

  const interaction = await prisma.workflowInteraction.findUnique({
    where: { id: input.interactionId },
    select: { id: true, status: true, policySnapshot: true, version: true },
  });
  if (!interaction || interaction.status !== "open") {
    throw Object.assign(new Error("Interaction is not open"), { code: "not_found" });
  }
  const policy = policyRecord(interaction.policySnapshot);
  if (typeof policy.commandId === "string" && input.reviewCommandId !== policy.commandId) {
    throw Object.assign(new Error("Page review revision changed"), { code: "interaction_revision_changed" });
  }
  const existingSubmissionId = typeof policy.submissionId === "string" ? policy.submissionId : null;
  const existingStatus = typeof policy.submissionStatus === "string" ? policy.submissionStatus : "open";
  if (existingSubmissionId === input.submissionId) {
    return {
      status: existingStatus === "submitted" ? "submitted" : "pending_delivery",
      submissionId: input.submissionId,
    };
  }
  if (existingStatus === "pending_delivery") {
    throw Object.assign(new Error("A submission is already pending TUI delivery"), {
      code: "interaction_submission_pending",
    });
  }

  const answersDigest = createHash("sha256")
    .update(JSON.stringify({ answers: input.answers, body: input.body }))
    .digest("hex");
  const submissionPayload = { answers: input.answers, body: input.body };
  if (Buffer.byteLength(JSON.stringify(submissionPayload), "utf8") > MAX_SUBMISSION_PAYLOAD_BYTES) {
    throw Object.assign(new Error("Page submission is too large"), { code: "validation_failed" });
  }
  const updated = await prisma.workflowInteraction.updateMany({
    where: { id: interaction.id, status: "open", version: interaction.version },
    data: {
      version: { increment: 1 },
      policySnapshot: {
        ...policy,
        submissionStatus: "pending_delivery",
        submissionId: input.submissionId,
        submissionDigest: answersDigest,
        // Moved into the ACK-recovery handoff on consumption and replaced
        // when the next review revision opens.
        submissionPayload,
        submissionActorUserId: input.userId,
        submittedAt: new Date().toISOString(),
      },
    },
  });
  if (updated.count !== 1) {
    throw Object.assign(new Error("Interaction changed"), { code: "version_conflict" });
  }
  return { status: "pending_delivery", submissionId: input.submissionId };
}
