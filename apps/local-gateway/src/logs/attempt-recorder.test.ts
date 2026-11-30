import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openGatewayDatabase, type GatewayDatabase } from "../persistence/sqlite";
import { createLogAttemptRecorder, executionReportScope, logRecordsFromReport } from "./attempt-recorder";
import { createLogIndexStore } from "./index-store";

/**
 * 日志落盘接线。
 *
 * 背景：日志中心能扫描 /logs、建索引、渲染正文，但全仓没有任何代码写
 * `worker.jsonl`，Worker Pod 也没挂 /logs。窄口径修复：把网关已经收到的 Worker
 * 执行报告落成 worker.jsonl，并登记到清理运行时用的尝试元数据表，
 * 让「日志中心」与「清理预演」有真实数据可读。
 */

const roots: string[] = [];
const databases: GatewayDatabase[] = [];

afterEach(async () => {
  for (const database of databases.splice(0)) database.close();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "humanthread-log-recorder-"));
  roots.push(root);
  const database = await openGatewayDatabase({ path: join(root, "gateway.db"), mode: "single", dataDir: root });
  databases.push(database);
  const logsRoot = join(root, "logs");
  const recorded: string[] = [];
  const recorder = createLogAttemptRecorder({
    logsRoot,
    index: createLogIndexStore(database),
    onAttemptRecorded: (meta) => recorded.push(meta.attemptKey),
  });
  return { recorder, logsRoot, recorded, companyDigest: "a".repeat(32) };
}

const SCOPE = {
  companyDigest: "a".repeat(32),
  projectSlug: "delivery-platform",
  taskShortId: "HT100210",
  attempt: "attempt-1",
};

describe("log attempt recorder", () => {
  it("appends worker reports as redacted worker.jsonl and indexes them", async () => {
    const { recorder, logsRoot } = await fixture();
    await recorder.record({
      scope: SCOPE,
      records: [
        { ts: "2026-11-30T08:00:00.000Z", level: "info", stream: "stdout", message: "worker started" },
        { ts: "2026-11-30T08:00:01.000Z", level: "error", stream: "stderr", message: "Authorization: Bearer sk-live-secret" },
      ],
    });
    const path = join(logsRoot, SCOPE.companyDigest, SCOPE.projectSlug, SCOPE.taskShortId, SCOPE.attempt, "worker.jsonl");
    const body = await readFile(path, "utf8");
    expect(body).toContain("worker started");
    // 脱敏在写盘前完成。
    expect(body).not.toContain("sk-live-secret");
    expect(body).toContain("[REDACTED]");
  });

  it("registers attempt metadata so cleanup preview can see it", async () => {
    const { recorder, recorded, logsRoot } = await fixture();
    await recorder.record({
      scope: SCOPE,
      records: [{ ts: "2026-11-30T08:00:00.000Z", level: "info", stream: "stdout", message: "hello" }],
      state: "completed",
    });
    expect(recorded).toEqual(["HT100210:attempt-1"]);
    const files = await recorder.attempts();
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ taskShortId: "HT100210", projectSlug: "delivery-platform", state: "completed" });
    expect(files[0]?.path.startsWith(logsRoot)).toBe(true);
  });

  it("keeps running attempts visible without an end time", async () => {
    const { recorder } = await fixture();
    await recorder.record({
      scope: SCOPE,
      records: [{ ts: "2026-11-30T08:00:00.000Z", level: "info", stream: "stdout", message: "running" }],
      state: "running",
    });
    const [attempt] = await recorder.attempts();
    expect(attempt?.state).toBe("running");
    expect(attempt?.endedAt).toBeUndefined();
  });

  it("falls back to the spool instead of throwing when /logs is unwritable", async () => {
    const { recorder } = await fixture();
    const spooled: string[] = [];
    const withSpool = createLogAttemptRecorder({
      logsRoot: "/proc/definitely-not-writable",
      spoolRoot: "/tmp/humanthread-log-spool-test",
      index: null,
      onSpooled: (path) => spooled.push(path),
    });
    await expect(withSpool.record({
      scope: SCOPE,
      records: [{ ts: "2026-11-30T08:00:00.000Z", level: "info", stream: "stdout", message: "offline" }],
    })).resolves.toBeUndefined();
    expect(spooled.length).toBeGreaterThan(0);
    await rm("/tmp/humanthread-log-spool-test", { recursive: true, force: true });
  });

  it("maps an event report to a readable log record", () => {
    const [record] = logRecordsFromReport({
      kind: "event",
      eventType: "agent.step.started",
      occurredAt: "2026-11-30T08:00:02.000Z",
      sequence: 3,
      payloadSummary: { step: 1 },
    });
    expect(record).toMatchObject({
      seq: 3,
      ts: "2026-11-30T08:00:02.000Z",
      level: "info",
      message: "event agent.step.started",
    });
  });

  it("maps result reports to stdout on success and stderr on failure", () => {
    const [success] = logRecordsFromReport({
      kind: "result",
      result: { outcome: "success" },
    }, () => new Date("2026-11-30T09:00:00.000Z"));
    expect(success).toMatchObject({ level: "info", stream: "stdout", message: "result success" });

    const [failure] = logRecordsFromReport({
      kind: "result",
      result: { outcome: "failure", failure: { code: "agent_crashed" } },
    }, () => new Date("2026-11-30T09:00:00.000Z"));
    expect(failure).toMatchObject({ level: "error", stream: "stderr" });
  });

  it("derives a collision-free log scope from the attempt task id", () => {
    const scope = executionReportScope({
      taskId: `smart-team-attempt:${"f".repeat(32)}`,
      slotId: "1".repeat(32),
      report: { kind: "event" },
      companyDigest: "a".repeat(32),
    });
    expect(scope).toMatchObject({
      companyDigest: "a".repeat(32),
      project: "unbound-project",
      projectSlug: "unbound-project",
      taskShortId: "attempt-ffffffff",
      attempt: "attempt-1",
    });
  });
});
