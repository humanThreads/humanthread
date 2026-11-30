import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openGatewayDatabase, type GatewayDatabase } from "../persistence/sqlite";
import { createLogIndexStore } from "./index-store";
import { createLogReader } from "./reader";
import type { WorkerLogRecord } from "./types";
import { createWorkerLogWriter } from "./writer";

const COMPANY = "a".repeat(32);
const LOCATION = {
  companyDigest: COMPANY,
  project: "delivery-platform",
  taskShortId: "HT100143",
  attempt: "attempt-1",
} as const;

interface Fixture {
  dataDir: string;
  logsRoot: string;
  database: GatewayDatabase;
  index: ReturnType<typeof createLogIndexStore>;
  reader: ReturnType<typeof createLogReader>;
  path: string;
}

let fixtures: Fixture[] = [];

async function setup(records: readonly WorkerLogRecord[] = []): Promise<Fixture> {
  const dataDir = await mkdtemp(join(tmpdir(), "gateway-logs-reader-"));
  const database = await openGatewayDatabase({ path: join(dataDir, "gateway.db"), mode: "single", dataDir });
  const index = createLogIndexStore(database);
  const logsRoot = join(dataDir, "logs");
  const writer = createWorkerLogWriter({ ...LOCATION, logsRoot });
  if (records.length > 0) await writer.append(records);
  await writer.close();
  await index.scan({ logsRoot });
  const fixture = {
    dataDir,
    logsRoot,
    database,
    index,
    reader: createLogReader({ index, maxBytesPerCall: 64 * 1024 }),
    path: writer.path,
  };
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  for (const fixture of fixtures) {
    try {
      fixture.database.close();
    } catch {
      // already closed
    }
    await rm(fixture.dataDir, { recursive: true, force: true });
  }
  fixtures = [];
});

function record(seq: number, overrides: Partial<WorkerLogRecord> = {}): WorkerLogRecord {
  return {
    seq,
    ts: `2026-11-04T09:00:${String(seq).padStart(2, "0")}.000Z`,
    level: "info",
    stream: "stdout",
    attempt: LOCATION.attempt,
    message: `line ${seq}`,
    ...overrides,
  };
}

describe("createLogReader", () => {
  it("paginates by byte offset and returns nextOffset without reading the whole file", async () => {
    const fixture = await setup(Array.from({ length: 10 }, (_, index) => record(index + 1)));
    const first = await fixture.reader.read({ ...LOCATION, limit: 4 });
    expect(first.found).toBe(true);
    expect(first.lines.map((line) => line.seq)).toEqual([1, 2, 3, 4]);
    expect(first.eof).toBe(false);
    expect(first.nextOffset).toBe(first.lines.at(-1)!.offset + first.lines.at(-1)!.size);

    const second = await fixture.reader.read({ ...LOCATION, afterOffset: first.nextOffset, limit: 4 });
    expect(second.lines.map((line) => line.seq)).toEqual([5, 6, 7, 8]);
    expect(second.nextOffset).toBe(second.lines.at(-1)!.offset + second.lines.at(-1)!.size);

    const third = await fixture.reader.read({ ...LOCATION, afterOffset: second.nextOffset, limit: 4 });
    expect(third.lines.map((line) => line.seq)).toEqual([9, 10]);
    expect(third.eof).toBe(true);

    const fourth = await fixture.reader.read({ ...LOCATION, afterOffset: third.nextOffset, limit: 4 });
    expect(fourth.lines).toEqual([]);
    expect(fourth.nextOffset).toBe(third.nextOffset);
    expect(fourth.eof).toBe(true);
  });

  it("tails new lines and advances nextOffset past filtered-out lines", async () => {
    const fixture = await setup([
      record(1, { level: "info" }),
      record(2, { level: "info" }),
      record(3, { level: "error" }),
    ]);
    const all = await fixture.reader.tail({ ...LOCATION, limit: 100 });
    expect(all.nextOffset).toBeGreaterThan(0);
    expect(all.eof).toBe(true);

    const filtered = await fixture.reader.read({
      ...LOCATION,
      afterOffset: all.nextOffset,
      levels: ["error"],
      limit: 10,
    });
    expect(filtered.lines).toEqual([]);
    expect(filtered.nextOffset).toBe(all.nextOffset);

    await appendFile(fixture.path, `${JSON.stringify(record(4, { level: "error", message: "boom" }))}\n`, "utf8");
    await fixture.index.scan({ logsRoot: fixture.logsRoot });

    const tailed = await fixture.reader.tail({ ...LOCATION, afterOffset: all.nextOffset });
    expect(tailed.lines.map((line) => line.message)).toEqual(["boom"]);
    expect(tailed.lines[0]?.level).toBe("error");
    expect(tailed.nextOffset).toBeGreaterThan(all.nextOffset);

    // 级别过滤在索引层完成：没有命中行时偏移保持不变即可，后续 error 行仍会被读到。
    await appendFile(fixture.path, `${JSON.stringify(record(5, { level: "info" }))}\n`, "utf8");
    await fixture.index.scan({ logsRoot: fixture.logsRoot });
    const noMatch = await fixture.reader.tail({
      ...LOCATION,
      afterOffset: tailed.nextOffset,
      levels: ["error"],
    });
    expect(noMatch.lines).toEqual([]);
    expect(noMatch.nextOffset).toBe(tailed.nextOffset);
    expect(noMatch.eof).toBe(true);

    // 关键字过滤在读取层完成：未命中的行也必须推进偏移，否则轮询会卡住。
    const keywordMiss = await fixture.reader.tail({
      ...LOCATION,
      afterOffset: tailed.nextOffset,
      keyword: "no-such-token",
    });
    expect(keywordMiss.lines).toEqual([]);
    expect(keywordMiss.nextOffset).toBeGreaterThan(tailed.nextOffset);
    expect(keywordMiss.eof).toBe(true);
  });

  it("filters by level, time range and case-insensitive keyword", async () => {
    const fixture = await setup([
      record(1, { ts: "2026-11-04T09:00:01.000Z", message: "Step STARTED" }),
      record(2, { ts: "2026-11-04T09:00:05.000Z", level: "warn", message: "slow response" }),
      record(3, { ts: "2026-11-04T09:00:09.000Z", level: "error", message: "step failed: timeout" }),
      record(4, { ts: "2026-11-04T09:01:00.000Z", level: "error", message: "cleanup complete" }),
    ]);
    expect((await fixture.reader.read({ ...LOCATION, levels: ["error"] })).lines.map((line) => line.seq))
      .toEqual([3, 4]);

    expect((await fixture.reader.read({
      ...LOCATION,
      fromTs: "2026-11-04T09:00:04.000Z",
      toTs: "2026-11-04T09:00:10.000Z",
    })).lines.map((line) => line.seq)).toEqual([2, 3]);

    expect((await fixture.reader.read({ ...LOCATION, keyword: "STEP" })).lines.map((line) => line.seq))
      .toEqual([1, 3]);
    expect((await fixture.reader.read({ ...LOCATION, keyword: "failed", levels: ["error"] })).lines.map((line) => line.seq))
      .toEqual([3]);
    expect((await fixture.reader.read({ ...LOCATION, keyword: "no-such-token" })).lines).toEqual([]);
  });

  it("bounds bytes read per call and can resume until the file is exhausted", async () => {
    const fixture = await setup(Array.from({ length: 40 }, (_, index) => record(index + 1)));
    const reader = createLogReader({ index: fixture.index, maxBytesPerCall: 300 });
    const seen: number[] = [];
    let offset = 0;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const page = await reader.read({ ...LOCATION, afterOffset: offset, limit: 500 });
      expect(page.bytesRead).toBeLessThanOrEqual(600);
      seen.push(...page.lines.map((line) => line.seq));
      if (page.eof) break;
      offset = page.nextOffset;
    }
    expect(seen).toEqual(Array.from({ length: 40 }, (_, index) => index + 1));
  });

  it("reports not-found for unknown task or attempt", async () => {
    const fixture = await setup([record(1)]);
    const missingTask = await fixture.reader.read({ ...LOCATION, taskShortId: "HT999999" });
    expect(missingTask).toMatchObject({ found: false, reason: "task_not_found", lines: [] });
    const missingAttempt = await fixture.reader.read({ ...LOCATION, attempt: "attempt-9" });
    expect(missingAttempt).toMatchObject({ found: false, reason: "attempt_not_found", lines: [] });
    const otherAttempt = await fixture.reader.read({ ...LOCATION, attempt: "attempt-1" });
    expect(otherAttempt.found).toBe(true);
  });

  it("rejects invalid filters with a stable error code", async () => {
    const fixture = await setup([record(1)]);
    await expect(fixture.reader.read({
      ...LOCATION,
      levels: ["fatal" as never],
    })).rejects.toMatchObject({ code: "gateway_logs_filter_invalid" });
    await expect(fixture.reader.read({
      ...LOCATION,
      keyword: "x".repeat(300),
    })).rejects.toMatchObject({ code: "gateway_logs_filter_invalid" });
    await expect(fixture.reader.read({
      ...LOCATION,
      fromTs: "not-a-time",
    })).rejects.toMatchObject({ code: "gateway_logs_filter_invalid" });
  });

  it("passes redaction flags through and never returns secrets", async () => {
    const fixture = await setup([
      record(1, { message: "auth token=ghp_abcdefghijklmnopqrstuvwxyz0123", fields: { password: "hunter2" } }),
    ]);
    const result = await fixture.reader.read({ ...LOCATION });
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toMatchObject({ level: "info", stream: "stdout", attempt: LOCATION.attempt, redacted: true });
    expect(result.lines[0]?.message).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123");
    expect(JSON.stringify(result.lines)).not.toContain("hunter2");
  });

  it("redacts secrets again while reading legacy or externally written jsonl", async () => {
    const fixture = await setup([record(1)]);
    const legacy = `${JSON.stringify(record(2, {
      ts: "2026-11-04T09:00:02.000Z",
      message: "legacy line password=hunter2 key sk-live-123456789",
    }))}\n`;
    await appendFile(fixture.path, legacy, "utf8");
    await fixture.index.scan({ logsRoot: fixture.logsRoot });

    const result = await fixture.reader.read({ ...LOCATION, limit: 10 });
    const last = result.lines.at(-1)!;
    expect(last.message).not.toContain("hunter2");
    expect(last.message).not.toContain("sk-live-123456789");
    expect(last.message).toContain("legacy line");
    expect(last.redacted).toBe(true);
  });

  it("lists tasks and attempts for the console tree", async () => {
    const fixture = await setup([record(1), record(2)]);
    expect(fixture.reader.listTasks().map((task) => task.taskShortId)).toEqual([LOCATION.taskShortId]);
    expect(fixture.reader.listAttempts({ taskShortId: LOCATION.taskShortId }).map((attempt) => attempt.attempt))
      .toEqual([LOCATION.attempt]);
  });
});
