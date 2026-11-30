import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openGatewayDatabase, type GatewayDatabase } from "../persistence/sqlite";
import { createAttemptLedger } from "./attempt-ledger";

/**
 * 执行尝试账本。
 *
 * 背景：控制台此前只读旧 `gateway_scheduler_tasks/queue` 快照，智能团队的尝试认领、
 * 租约代次与失败原因完全不可见——运维只能看 Pod 日志猜。这里把每次认领/回报
 * 落到网关自己的 SQLite，供「执行队列」页只读展示。
 *
 * 边界：账本只是网关侧执行身份索引，不改变平台业务状态；父任务由平台维护。
 */

const roots: string[] = [];
const databases: GatewayDatabase[] = [];

afterEach(async () => {
  for (const database of databases.splice(0)) database.close();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "humanthread-attempt-ledger-"));
  roots.push(root);
  const database = await openGatewayDatabase({ path: join(root, "gateway.db"), mode: "single", dataDir: root });
  databases.push(database);
  return { database, ledger: createAttemptLedger(database) };
}

const ATTEMPT = "a".repeat(32);
const REQUEST = "b".repeat(32);

function record(overrides: Record<string, unknown> = {}) {
  return {
    attemptId: ATTEMPT,
    requestId: REQUEST,
    taskShortId: "HT100211",
    projectSlug: "humanthread",
    state: "claimed" as const,
    leaseGeneration: 2,
    leaseOwner: "gateway:fixture",
    startedAt: "2026-11-30T08:00:00.000Z",
    reason: null,
    ...overrides,
  };
}

describe("attempt ledger", () => {
  it("records a claim and lists it back with lease generation", async () => {
    const { ledger } = await fixture();
    ledger.upsert(record());
    const rows = ledger.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      attemptId: ATTEMPT,
      requestId: REQUEST,
      state: "claimed",
      leaseGeneration: 2,
      leaseOwner: "gateway:fixture",
    });
  });

  it("keeps one row per attempt and advances state on report", async () => {
    const { ledger } = await fixture();
    ledger.upsert(record());
    ledger.upsert(record({ state: "running" }));
    ledger.upsert(record({ state: "failed", reason: "worker_not_ready" }));
    const rows = ledger.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.state).toBe("failed");
    expect(rows[0]?.reason).toBe("worker_not_ready");
  });

  it("orders newest first so the queue page shows recent work", async () => {
    const { ledger } = await fixture();
    ledger.upsert(record({ attemptId: "1".repeat(32), startedAt: "2026-11-30T08:00:00.000Z" }));
    ledger.upsert(record({ attemptId: "2".repeat(32), startedAt: "2026-11-30T09:00:00.000Z" }));
    const rows = ledger.list();
    expect(rows.map((row) => row.attemptId)).toEqual(["2".repeat(32), "1".repeat(32)]);
  });

  it("rejects non-lowercase-hex attempt ids instead of silently storing them", async () => {
    const { ledger } = await fixture();
    expect(() => ledger.upsert(record({ attemptId: "NOT-A-DIGEST" }))).toThrow(/attempt_id_invalid/u);
  });

  it("returns an empty list for a fresh database", async () => {
    const { ledger } = await fixture();
    expect(ledger.list()).toEqual([]);
  });
});
