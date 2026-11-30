/**
 * Statuses in which a run still owns its Worker lease and may be renewed.
 * Mirrors the lease predicates used by the heartbeat and recovery paths.
 */
export const WORKER_LEASE_ACTIVE_STATUSES = [
  "claimed",
  "starting",
  "running",
  "waiting_approval",
  "waiting_tui_interaction",
] as const;

/**
 * Grace period between the Worker reporting that it finished an Attempt locally
 * and the platform declaring that Attempt abandoned. A result that is merely
 * being retried must not be reclaimed out from under the Worker.
 */
export const ABANDONED_ATTEMPT_GRACE_MS = 120_000;

/**
 * `AgentRun.exitReason` for a run reclaimed because its live Worker had already
 * finished the Attempt locally. Kept next to the liveness predicate so the
 * reclaim path and the recovery path cannot disagree on the string.
 */
export const WORKER_ATTEMPT_ABANDONED_REASON = "worker_attempt_abandoned";

/**
 * Lifecycle events the Worker emits exactly once, at the end of a stage, before
 * it delivers the terminal result. Seeing one of them for an Attempt proves the
 * Worker stopped working on that Attempt.
 */
export const TERMINAL_ATTEMPT_EVENT_TYPES = ["worker.stage.completed", "worker.stage.failed"] as const;

export interface WorkerProcessLivenessInput {
  /** Lease identity recorded on the run when the Worker claimed it. */
  run: {
    linuxWorkerPoolSessionId: string | null;
    workerProcessEpoch: string | null;
    status: string;
  };
  /** Current session row, or null when the session no longer exists. */
  session: {
    id: string;
    processEpoch: string | null;
    status: string;
    revokedAt: Date | null;
    expiresAt: Date;
  } | null;
  /** Process generation reported by the reconnecting Worker. */
  processEpoch: string;
  now: Date;
}

/**
 * An expired lease only proves the platform stopped hearing from the Worker; it
 * is not proof the process died. When the session is still alive and both the
 * session and the run carry the generation the Worker is now reporting, the
 * Attempt is still owned by that process and must be renewed instead of
 * orphaned.
 *
 * This is the single authority for "is this Worker process still alive"; the
 * heartbeat and the orphan recovery both call it, so they can never disagree.
 */
export function isWorkerProcessStillAlive(input: WorkerProcessLivenessInput): boolean {
  const { run, session } = input;
  if (!session) return false;
  if (session.status !== "active" || session.revokedAt !== null || session.expiresAt <= input.now) return false;
  if (session.processEpoch === null || session.processEpoch !== input.processEpoch) return false;
  if (run.linuxWorkerPoolSessionId !== session.id) return false;
  if (run.workerProcessEpoch === null || run.workerProcessEpoch !== input.processEpoch) return false;
  return (WORKER_LEASE_ACTIVE_STATUSES as readonly string[]).includes(run.status);
}

/**
 * "The process is alive" and "the process still owns this Attempt" are different
 * questions. A Worker that emitted the terminal stage event for an Attempt has
 * ended that Attempt locally; if the result never reached the platform, the run
 * stays leased forever because the liveness check keeps saying the process is
 * fine. This is the second authority that closes that gap.
 */
export function isAttemptAbandonedByWorker(input: {
  runStatus: string;
  /** Occurred-at of the terminal stage event reported for this Attempt, if any. */
  terminalAttemptEventAt: Date | null;
  now: Date;
  graceMs?: number;
}): boolean {
  if (!(WORKER_LEASE_ACTIVE_STATUSES as readonly string[]).includes(input.runStatus)) return false;
  if (input.terminalAttemptEventAt === null) return false;
  const grace = input.graceMs ?? ABANDONED_ATTEMPT_GRACE_MS;
  return input.now.getTime() - input.terminalAttemptEventAt.getTime() >= grace;
}

export interface TerminalAttemptEventDb {
  orchestrationEvent: {
    findMany(args: unknown): Promise<Array<{ occurredAt: Date; payload: unknown }>>;
  };
}

/**
 * Reads when the Worker reported the end of one Attempt. Events are matched by
 * node run and filtered on the payload's `attemptId`, so a previous Attempt's
 * terminal event can never release the current one.
 */
export async function readTerminalAttemptEventAt(
  db: TerminalAttemptEventDb,
  input: { loopNodeRunId: string; loopNodeAttemptId: string },
): Promise<Date | null> {
  const events = await db.orchestrationEvent.findMany({
    where: {
      aggregateId: input.loopNodeRunId,
      eventType: { in: [...TERMINAL_ATTEMPT_EVENT_TYPES] },
    },
    orderBy: { occurredAt: "desc" },
    take: 25,
    select: { occurredAt: true, payload: true },
  });
  for (const event of events) {
    const payload = event.payload;
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) continue;
    if (Reflect.get(payload, "attemptId") === input.loopNodeAttemptId) return event.occurredAt;
  }
  return null;
}
