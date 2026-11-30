import "dotenv/config";
import { createHash } from "node:crypto";

import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { PrismaClient } from "@prisma/client";

/**
 * Interactions that are not bound to one Attempt carry this sentinel. Page
 * interactions created before `WorkflowInteraction.attemptKey` existed were
 * written by this default, so their owning Attempt has to be recovered from the
 * Attempt history of the node run.
 */
export const TUI_PAGE_ATTEMPT_KEY_SENTINEL = "00000000000000000000000000000000";

export function attemptKeyOfAttemptId(attemptId) {
  return createHash("md5").update(attemptId).digest("hex");
}

function timeOf(value) {
  if (value === null || value === undefined) return 0;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? 0 : time;
}

/**
 * Plans the backfill without touching the database: every historical page
 * interaction is bound to the Attempt that was running when it opened. Anything
 * ambiguous (no Attempt, or an identity that would collide with another row) is
 * reported as a warning and left alone instead of being guessed.
 */
export function planTuiPageInteractionAttemptKeyBackfill({ interactions, attempts }) {
  const updates = [];
  const warnings = [];
  const claimed = new Set(
    interactions.map((row) => `${row.loopNodeRunId}\u0000${row.activationNo}\u0000${row.attemptKey}`),
  );
  for (const interaction of interactions) {
    if (interaction.kind !== "tui_page_interaction") continue;
    if (interaction.attemptKey !== TUI_PAGE_ATTEMPT_KEY_SENTINEL) continue;
    const openedAt = timeOf(interaction.createdAt);
    const candidate = attempts
      .filter((attempt) => attempt.loopNodeRunId === interaction.loopNodeRunId)
      // Only Attempts that existed when the page opened can own it.
      .filter((attempt) => timeOf(attempt.startedAt) <= openedAt)
      .sort((left, right) => timeOf(right.startedAt) - timeOf(left.startedAt) || right.attempt - left.attempt)[0];
    if (!candidate) {
      warnings.push(`attempt_missing:${interaction.id}`);
      continue;
    }
    const attemptKey = attemptKeyOfAttemptId(candidate.id);
    const identity = `${interaction.loopNodeRunId}\u0000${interaction.activationNo}\u0000${attemptKey}`;
    if (claimed.has(identity)) {
      warnings.push(`identity_conflict:${interaction.id}`);
      continue;
    }
    claimed.add(identity);
    updates.push({ id: interaction.id, attemptId: candidate.id, attemptKey });
  }
  return { updates, warnings };
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("DATABASE_URL is required to backfill page interaction attempt keys.");
  const apply = process.argv.slice(2).includes("--apply");
  const prisma = new PrismaClient({ adapter: new PrismaMariaDb(databaseUrl) });
  try {
    const interactions = await prisma.workflowInteraction.findMany({
      select: {
        id: true,
        kind: true,
        loopNodeRunId: true,
        activationNo: true,
        attemptKey: true,
        createdAt: true,
      },
    });
    const nodeRunIds = [...new Set(interactions.map((row) => row.loopNodeRunId))];
    const attempts = nodeRunIds.length === 0 ? [] : await prisma.loopNodeAttempt.findMany({
      where: { loopNodeRunId: { in: nodeRunIds } },
      select: { id: true, loopNodeRunId: true, attempt: true, status: true, startedAt: true },
    });
    const plan = planTuiPageInteractionAttemptKeyBackfill({ interactions, attempts });
    console.log(JSON.stringify({
      mode: apply ? "apply" : "dry-run",
      interactions: interactions.length,
      updates: plan.updates.length,
      warnings: plan.warnings,
    }));
    if (!apply) return;
    for (const update of plan.updates) {
      // Guarded by the sentinel so a second run cannot rewrite a bound row.
      const result = await prisma.workflowInteraction.updateMany({
        where: { id: update.id, attemptKey: TUI_PAGE_ATTEMPT_KEY_SENTINEL },
        data: { attemptKey: update.attemptKey, version: { increment: 1 } },
      });
      if (result.count !== 1) throw new Error(`Page interaction attempt key backfill conflict: ${update.id}`);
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
