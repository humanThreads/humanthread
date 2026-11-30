import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openGatewayDatabase, type GatewayDatabase } from "../persistence/sqlite";
import { createLogIndexStore, type LogIndexStore } from "./index-store";
import { workerLogFilePath, type WorkerLogRecord } from "./types";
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
  index: LogIndexStore;
}

let fixtures: Fixture[] = [];

async function createFixture(): Promise<Fixture> {
  const dataDir = await mkdtemp(join(tmpdir(), "gateway-logs-index-"));
  const database = await openGatewayDatabase({ path: join(dataDir, "gateway.db"), mode: "single", dataDir });
  const fixture = {
    dataDir,
    logsRoot: join(dataDir, "logs"),
    database,
    index: createLogIndexStore(database),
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
    ts: `2026-11-04T09:00:0${Math.min(seq, 9)}.000Z`,
    level: "info",
    stream: "stdout",
    attempt: LOCATION.attempt,
    message: `line ${seq}`,
    ...overrides,
  };
}

async function writeLogFile(logsRoot: string, records: readonly WorkerLogRecord[]): Promise<string> {
  const writer = createWorkerLogWriter({ ...LOCATION, logsRoot });
  await writer.append(records);
  await writer.close();
  return writer.path;
}

describe("createLogIndexStore", () => {
  it("indexes JSONL lines with byte offsets and sizes without storing the body", async () => {
    const fixture = await createFixture();
    const path = await writeLogFile(fixture.logsRoot, [
      record(1),
      record(2, { level: "warn", stream: "stderr" }),
      record(3),
    ]);
    const content = await readFile(path, "utf8");
    const lines = content.split("\n").filter(Boolean);

    const result = await fixture.index.scan({ logsRoot: fixture.logsRoot });
    expect(result).toMatchObject({ available: true, files: 1, indexed: 3, skipped: 0 });
    expect(fixture.index.stats()).toEqual({ lines: 3, files: 1, bytes: content.length });

    const rows = fixture.index.queryLines({ taskShortId: LOCATION.taskShortId });
    expect(rows).toHaveLength(3);
    let expectedOffset = 0;
    for (const [index, row] of rows.entries()) {
      expect(row.id).toMatch(/^[a-f0-9]{32}$/u);
      expect(row.companyDigest).toBe(COMPANY);
      expect(row.project).toBe(LOCATION.project);
      expect(row.attempt).toBe(LOCATION.attempt);
      expect(row.level).toBe(index === 1 ? "warn" : "info");
      expect(row.seq).toBe(index + 1);
      expect(row.offset).toBe(expectedOffset);
      expect(row.size).toBe(Buffer.byteLength(lines[index]!, "utf8") + 1);
      expect(row.path).toBe(path);
      expectedOffset += row.size;
    }
    expect(fixture.index.fileEnd({ path })).toBe(content.length);

    const raw = fixture.database.queryOne("SELECT * FROM logs_index LIMIT 1")!;
    expect(Object.keys(raw)).not.toContain("message");
    expect(JSON.stringify(raw)).not.toContain("line 1");
    expect(fixture.database.migrationVersions()).toContain(17);
  });

  it("is idempotent on rescan and indexes only newly appended lines", async () => {
    const fixture = await createFixture();
    const path = await writeLogFile(fixture.logsRoot, [record(1), record(2)]);
    await fixture.index.scan({ logsRoot: fixture.logsRoot });
    expect(fixture.index.stats().lines).toBe(2);

    const second = await fixture.index.scan({ logsRoot: fixture.logsRoot });
    expect(second).toMatchObject({ files: 1, indexed: 0 });
    expect(fixture.index.stats().lines).toBe(2);

    await appendFile(path, `${JSON.stringify(record(3))}\n`, "utf8");
    const third = await fixture.index.scan({ logsRoot: fixture.logsRoot });
    expect(third).toMatchObject({ indexed: 1 });
    expect(fixture.index.queryLines({ taskShortId: LOCATION.taskShortId }).map((row) => row.seq)).toEqual([1, 2, 3]);
  });

  it("keeps the index usable across a gateway restart", async () => {
    const first = await createFixture();
    const path = await writeLogFile(first.logsRoot, [record(1), record(2)]);
    await first.index.scan({ logsRoot: first.logsRoot });
    first.database.close();

    const reopened = await openGatewayDatabase({ path: join(first.dataDir, "gateway.db"), mode: "single", dataDir: first.dataDir });
    const index = createLogIndexStore(reopened);
    const afterRestart = await index.scan({ logsRoot: first.logsRoot });
    expect(afterRestart).toMatchObject({ indexed: 0, files: 1 });
    expect(index.stats().lines).toBe(2);
    expect(index.queryLines({ taskShortId: LOCATION.taskShortId })).toHaveLength(2);

    await appendFile(path, `${JSON.stringify(record(3))}\n`, "utf8");
    expect((await index.scan({ logsRoot: first.logsRoot })).indexed).toBe(1);
    expect(index.queryLines({ taskShortId: LOCATION.taskShortId })).toHaveLength(3);
    reopened.close();
  });

  it("does not index an incomplete trailing line until it is complete", async () => {
    const fixture = await createFixture();
    const path = workerLogFilePath({ ...LOCATION, root: fixture.logsRoot });
    await mkdir(join(path, ".."), { recursive: true });
    const first = `${JSON.stringify(record(1))}\n`;
    await writeFile(path, `${first}${JSON.stringify(record(2)).slice(0, 20)}`, "utf8");

    expect((await fixture.index.scan({ logsRoot: fixture.logsRoot })).indexed).toBe(1);
    await appendFile(path, `${JSON.stringify(record(2)).slice(20)}\n`, "utf8");
    expect((await fixture.index.scan({ logsRoot: fixture.logsRoot })).indexed).toBe(1);
    expect(fixture.index.queryLines({ taskShortId: LOCATION.taskShortId }).map((row) => row.seq)).toEqual([1, 2]);
  });

  it("reindexes a truncated or rotated file instead of returning stale rows", async () => {
    const fixture = await createFixture();
    const path = await writeLogFile(fixture.logsRoot, [record(1), record(2), record(3)]);
    await fixture.index.scan({ logsRoot: fixture.logsRoot });
    expect(fixture.index.stats().lines).toBe(3);

    const replacement = `${JSON.stringify(record(1, { message: "rotated" }))}\n`;
    await writeFile(path, replacement, "utf8");
    const result = await fixture.index.scan({ logsRoot: fixture.logsRoot });
    expect(result.indexed).toBe(1);
    const rows = fixture.index.queryLines({ taskShortId: LOCATION.taskShortId });
    expect(rows).toHaveLength(1);
    expect(fixture.index.stats().lines).toBe(1);
  });

  it("skips malformed lines and keeps indexing valid ones", async () => {
    const fixture = await createFixture();
    const path = workerLogFilePath({ ...LOCATION, root: fixture.logsRoot });
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, [
      JSON.stringify(record(1)),
      "{\"seq\":2,\"level\":\"fatal\"}",
      JSON.stringify(record(3)),
      "",
    ].join("\n"), "utf8");

    const result = await fixture.index.scan({ logsRoot: fixture.logsRoot });
    expect(result.indexed).toBe(2);
    expect(result.skipped).toBe(1);
    expect(fixture.index.queryLines({ taskShortId: LOCATION.taskShortId }).map((row) => row.seq)).toEqual([1, 3]);
  });

  it("groups tasks and attempts for the console tree", async () => {
    const fixture = await createFixture();
    await writeLogFile(fixture.logsRoot, [record(1), record(2, { level: "error" })]);
    const otherLocation = { ...LOCATION, attempt: "attempt-2" };
    const second = createWorkerLogWriter({ ...otherLocation, logsRoot: fixture.logsRoot });
    await second.append(record(1, { attempt: "attempt-2", ts: "2026-11-04T10:00:00.000Z" }));
    await second.close();
    await fixture.index.scan({ logsRoot: fixture.logsRoot });

    const tasks = fixture.index.tasks();
    expect(tasks).toEqual([expect.objectContaining({
      companyDigest: COMPANY,
      project: LOCATION.project,
      taskShortId: LOCATION.taskShortId,
      attempts: 2,
      lines: 3,
    })]);
    const attempts = fixture.index.attempts({ taskShortId: LOCATION.taskShortId });
    expect(attempts.map((attempt) => attempt.attempt).sort()).toEqual(["attempt-1", "attempt-2"]);

    const filtered = fixture.index.queryLines({ taskShortId: LOCATION.taskShortId, levels: ["error"] });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.level).toBe("error");
    const byTime = fixture.index.queryLines({
      taskShortId: LOCATION.taskShortId,
      fromTs: "2026-11-04T09:30:00.000Z",
    });
    expect(byTime).toHaveLength(1);
  });

  it("reports an unavailable logs root without throwing", async () => {
    const fixture = await createFixture();
    const result = await fixture.index.scan({ logsRoot: join(fixture.dataDir, "missing-logs") });
    expect(result).toMatchObject({ available: false, files: 0, indexed: 0 });
  });
});
