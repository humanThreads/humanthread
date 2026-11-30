import "dotenv/config";

import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { PrismaClient } from "@prisma/client";

import {
  isAttemptAbandonedByWorker,
  isWorkerProcessStillAlive,
  readTerminalAttemptEventAt,
  WORKER_ATTEMPT_ABANDONED_REASON,
  WORKER_LEASE_ACTIVE_STATUSES,
} from "../packages/db/dist/index.js";

/**
 * Targeted convergence for a run whose Worker process is still alive but which
 * already ended the Attempt locally and never delivered its result. The routine
 * scheduler reclaims these on its own once the platform carries the same
 * predicate; this script exists so one known-stuck run can be converged
 * immediately, using the exact decision functions the platform uses.
 */
export function parseConvergenceArgs(argv) {
  const index = argv.indexOf("--agent-run");
  const agentRunId = index === -1 ? "" : (argv[index + 1] ?? "").trim();
  if (!agentRunId) throw new Error("usage: node prisma/converge-abandoned-worker-attempt.mjs --agent-run <id> [--apply]");
  return { agentRunId, apply: argv.includes("--apply") };
}

/**
 * Pure decision: the same two authorities the scheduler uses, in the same order.
 * Anything else (a valid lease, a replaced process, no terminal event) is left
 * to the routine paths so this script can never widen the platform's semantics.
 */
export function convergenceDecision(input) {
  const { run, session, now } = input;
  if (!(WORKER_LEASE_ACTIVE_STATUSES.includes(run.status))) {
    return { converge: false, reason: "run_not_active" };
  }
  if (run.linuxWorkerPoolSessionId === null || run.workerProcessEpoch === null) {
    return { converge: false, reason: "no_worker_process" };
  }
  if (!run.leaseExpiresAt || run.leaseExpiresAt > now) {
    return { converge: false, reason: "lease_still_valid" };
  }
  if (!isWorkerProcessStillAlive({
    run: {
      linuxWorkerPoolSessionId: run.linuxWorkerPoolSessionId,
      workerProcessEpoch: run.workerProcessEpoch,
      status: run.status,
    },
    session,
    processEpoch: run.workerProcessEpoch,
    now,
  })) {
    return { converge: false, reason: "worker_process_not_alive" };
  }
  if (!isAttemptAbandonedByWorker({
    runStatus: run.status,
    terminalAttemptEventAt: input.terminalAttemptEventAt,
    now,
  })) {
    return { converge: false, reason: "attempt_not_abandoned" };
  }
  return {
    converge: true,
    reason: WORKER_ATTEMPT_ABANDONED_REASON,
    exitReason: WORKER_ATTEMPT_ABANDONED_REASON,
  };
}

async function main() {
  const { agentRunId, apply } = parseConvergenceArgs(process.argv.slice(2));
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("DATABASE_URL is required to converge an abandoned Worker attempt.");
  const prisma = new PrismaClient({ adapter: new PrismaMariaDb(databaseUrl) });
  const now = new Date();
  try {
    const run = await prisma.agentRun.findUnique({
      where: { id: agentRunId },
      select: {
        id: true,
        status: true,
        loopRunId: true,
        loopNodeRunId: true,
        linuxWorkerPoolSessionId: true,
        workerProcessEpoch: true,
        leaseExpiresAt: true,
        loopNodeAttempt: { select: { id: true } },
      },
    });
    if (!run) throw new Error(`AgentRun not found: ${agentRunId}`);
    const session = run.linuxWorkerPoolSessionId === null
      ? null
      : await prisma.workerPoolSession.findUnique({
        where: { id: run.linuxWorkerPoolSessionId },
        select: { id: true, processEpoch: true, status: true, revokedAt: true, expiresAt: true },
      });
    const terminalAttemptEventAt = run.loopNodeRunId !== null && run.loopNodeAttempt !== null
      ? await readTerminalAttemptEventAt(prisma, {
        loopNodeRunId: run.loopNodeRunId,
        loopNodeAttemptId: run.loopNodeAttempt.id,
      })
      : null;
    const decision = convergenceDecision({
      run: { ...run, loopNodeAttemptId: run.loopNodeAttempt?.id ?? null },
      session,
      terminalAttemptEventAt,
      now,
    });
    console.log(JSON.stringify({
      mode: apply ? "apply" : "dry-run",
      agentRunId: run.id,
      status: run.status,
      loopRunId: run.loopRunId,
      loopNodeAttemptId: run.loopNodeAttempt?.id ?? null,
      leaseExpiresAt: run.leaseExpiresAt,
      terminalAttemptEventAt,
      decision,
    }));
    if (!apply || !decision.converge) return;

    const orphaned = await prisma.agentRun.updateMany({
      where: {
        id: run.id,
        status: { in: [...WORKER_LEASE_ACTIVE_STATUSES] },
        leaseExpiresAt: { lte: now },
      },
      data: {
        status: "orphaned",
        finishedAt: now,
        exitReason: decision.exitReason,
        version: { increment: 1 },
      },
    });
    if (orphaned.count !== 1) throw new Error(`Abandoned attempt convergence conflicted: ${run.id}`);
    if (run.loopRunId !== null) {
      // Re-arm rather than no-op: a message the old code already consumed must
      // reach the recovery handler of the deployed platform.
      await prisma.outboxMessage.upsert({
        where: { id: `recover:${run.id}` },
        create: {
          id: `recover:${run.id}`,
          topic: "run.recover",
          aggregateType: "loop",
          aggregateId: run.loopRunId,
          payload: { loopRunId: run.loopRunId, runId: run.id, reason: "orphaned" },
          availableAt: now,
        },
        update: {
          publishedAt: null,
          claimedAt: null,
          claimToken: null,
          claimExpiresAt: null,
          deadLetteredAt: null,
          lastError: null,
          availableAt: now,
        },
      });
    }
    console.log(JSON.stringify({ mode: "applied", agentRunId: run.id, exitReason: decision.exitReason }));
  } finally {
    await prisma.$disconnect();
  }
}

if (import.meta.url === new URL(process.argv[1], "file:").href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
