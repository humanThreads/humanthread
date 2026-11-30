#!/usr/bin/env node
/**
 * Cancels the JT chapter-production Run that was left `running` by the
 * `platform_action` node without an action key. The Run is pinned to the
 * immutable v1 graph, so it can only repeat the same failure; the repaired v2
 * version is already published and active for new Runs.
 *
 * Dry run (default): prints the planned transition.
 * Apply: `HT_REPAIR_APPLY=1`.
 */
const LOOP_RUN_ID = "loop_run:b92b38ad31d892d5c51f985040d697db1b8e75fb72885747dec72d29c97b4537";

async function main() {
  const apply = process.argv.includes("--apply") || process.env.HT_REPAIR_APPLY === "1";
  const { prisma, invalidateLoopRunAgentLeases } = await import("/app/packages/db/dist/index.js");
  try {
    const run = await prisma.loopRun.findUnique({
      where: { id: LOOP_RUN_ID },
      select: { id: true, status: true, version: true, loopVersionId: true, stopReason: true, finishedAt: true },
    });
    if (!run) throw new Error("LoopRun not found");
    console.log(JSON.stringify({ phase: "plan", run }, null, 2));
    if (run.status !== "running") {
      console.log(JSON.stringify({ phase: "skipped", reason: `status=${run.status}` }));
      return;
    }
    if (!apply) {
      console.log(JSON.stringify({ phase: "dry-run", applied: false }));
      return;
    }
    const now = new Date();
    const result = await prisma.$transaction(async (tx) => {
      const updated = await tx.loopRun.updateMany({
        where: { id: run.id, version: run.version, status: "running" },
        data: {
          status: "cancelled",
          statusReason: "cancelled_by_user",
          stopReason: "cancelled_by_user",
          version: run.version + 1,
          finishedAt: now,
        },
      });
      if (updated.count !== 1) throw new Error("LoopRun version conflict");
      await invalidateLoopRunAgentLeases({ tx, loopRunId: run.id, reason: "cancel", now });
      return { id: run.id, status: "cancelled", version: run.version + 1 };
    });
    console.log(JSON.stringify({ phase: "applied", result }, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

await main();
