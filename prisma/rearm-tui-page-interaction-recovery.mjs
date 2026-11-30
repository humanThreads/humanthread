import "dotenv/config";

import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { PrismaClient } from "@prisma/client";

const TUI_PAGE_WAIT_PREFIX = "tui_page_interaction:";

/**
 * Recovery messages that the pre-fix worker already consumed without converging
 * the Run. Re-arming is what lets a Run parked on `waiting` reach the repaired
 * `recoverOrphanedGraphNode`; without it the message stays published forever and
 * the Run never leaves `waiting`.
 */
export function planTuiPageInteractionRecoveryRearm({ runs }) {
  const requeue = [];
  const create = [];
  for (const run of runs) {
    if (run.agentRunStatus !== "orphaned") continue;
    if (run.loopRunStatus !== "waiting") continue;
    if (typeof run.loopRunStatusReason !== "string"
      || !run.loopRunStatusReason.startsWith(TUI_PAGE_WAIT_PREFIX)) continue;
    const outboxId = run.outboxId ?? `recover:${run.agentRunId}`;
    if (run.outboxId !== null && run.outboxId !== undefined) {
      // Only a delivered or dead-lettered message needs re-arming; a pending one
      // is already on its way.
      if (run.outboxPublishedAt === null && run.outboxDeadLetteredAt === null) continue;
      requeue.push({ agentRunId: run.agentRunId, loopRunId: run.loopRunId, outboxId });
      continue;
    }
    create.push({ agentRunId: run.agentRunId, loopRunId: run.loopRunId, outboxId });
  }
  return { requeue, create };
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("DATABASE_URL is required to re-arm page interaction recovery.");
  const apply = process.argv.slice(2).includes("--apply");
  const prisma = new PrismaClient({ adapter: new PrismaMariaDb(databaseUrl) });
  try {
    const runs = await prisma.agentRun.findMany({
      where: {
        loopRunId: { not: null },
        loopNodeRunId: { not: null },
        status: "orphaned",
        loopRun: { is: { status: "waiting", statusReason: { startsWith: TUI_PAGE_WAIT_PREFIX } } },
      },
      select: {
        id: true,
        status: true,
        loopRunId: true,
        loopRun: { select: { status: true, statusReason: true } },
      },
    });
    const outboxMessages = runs.length === 0 ? [] : await prisma.outboxMessage.findMany({
      where: { id: { in: runs.map((run) => `recover:${run.id}`) } },
      select: { id: true, publishedAt: true, deadLetteredAt: true },
    });
    const byId = new Map(outboxMessages.map((message) => [message.id, message]));
    const plan = planTuiPageInteractionRecoveryRearm({
      runs: runs.map((run) => ({
        agentRunId: run.id,
        loopRunId: run.loopRunId,
        agentRunStatus: run.status,
        loopRunStatus: run.loopRun?.status ?? null,
        loopRunStatusReason: run.loopRun?.statusReason ?? null,
        outboxId: byId.get(`recover:${run.id}`)?.id ?? null,
        outboxPublishedAt: byId.get(`recover:${run.id}`)?.publishedAt ?? null,
        outboxDeadLetteredAt: byId.get(`recover:${run.id}`)?.deadLetteredAt ?? null,
      })),
    });
    console.log(JSON.stringify({
      mode: apply ? "apply" : "dry-run",
      candidates: runs.length,
      requeue: plan.requeue.length,
      create: plan.create.length,
      agentRunIds: [...plan.requeue, ...plan.create].map((entry) => entry.agentRunId),
    }));
    if (!apply) return;
    const now = new Date();
    for (const entry of plan.requeue) {
      // Re-arm in place: the message keeps its identity so a concurrent worker
      // cannot end up with two recovery messages for one Run.
      await prisma.outboxMessage.update({
        where: { id: entry.outboxId },
        data: {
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
    for (const entry of plan.create) {
      await prisma.outboxMessage.create({
        data: {
          id: entry.outboxId,
          topic: "run.recover",
          aggregateType: "loop",
          aggregateId: entry.loopRunId,
          payload: { loopRunId: entry.loopRunId, runId: entry.agentRunId, reason: "orphaned" },
          availableAt: now,
        },
      });
    }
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
