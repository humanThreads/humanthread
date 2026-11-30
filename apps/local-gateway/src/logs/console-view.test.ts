import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { openGatewayDatabase, type GatewayDatabase } from "../persistence/sqlite";
import { loadLogsConsoleView, type LogsConsoleSource } from "./console-view";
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
  source: LogsConsoleSource;
}

let fixtures: Fixture[] = [];

async function setup(): Promise<Fixture> {
  const dataDir = await mkdtemp(join(tmpdir(), "gateway-logs-console-"));
  const database = await openGatewayDatabase({ path: join(dataDir, "gateway.db"), mode: "single", dataDir });
  const logsRoot = join(dataDir, "logs");
  const index = createLogIndexStore(database);
  const source: LogsConsoleSource = {
    logsRoot,
    index,
    reader: createLogReader({ index }),
    scan: () => index.scan({ logsRoot }),
  };
  const fixture = { dataDir, logsRoot, database, source };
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

async function write(fixture: Fixture, records: readonly WorkerLogRecord[], attempt = LOCATION.attempt): Promise<void> {
  const writer = createWorkerLogWriter({ ...LOCATION, attempt, logsRoot: fixture.logsRoot });
  await writer.append(records);
  await writer.close();
}

describe("loadLogsConsoleView", () => {
  it("reports the index as unavailable when no source is mounted", async () => {
    const view = await loadLogsConsoleView({ source: null });
    expect(view).toMatchObject({
      state: "unavailable",
      errorCode: "gateway_logs_index_unavailable",
      tasks: [],
      lines: [],
    });
  });

  it("reports the logs root as unavailable when it cannot be scanned", async () => {
    const fixture = await setup();
    const source: LogsConsoleSource = {
      ...fixture.source,
      logsRoot: join(fixture.dataDir, "missing-logs"),
      scan: () => fixture.source.index.scan({ logsRoot: join(fixture.dataDir, "missing-logs") }),
    };
    const view = await loadLogsConsoleView({ source });
    expect(view.state).toBe("unavailable");
    expect(view.errorCode).toBe("gateway_logs_root_unavailable");
  });

  it("shows an empty state when the index has no attempts", async () => {
    const fixture = await setup();
    await mkdir(fixture.logsRoot, { recursive: true });
    const view = await loadLogsConsoleView({ source: fixture.source });
    expect(view.state).toBe("empty");
    expect(view.tasks).toEqual([]);
    expect(view.lines).toEqual([]);
  });

  it("builds the project → task → attempt tree, reads lines and context", async () => {
    const fixture = await setup();
    await write(fixture, [record(1), record(2, { level: "warn", message: "slow" })]);
    await write(fixture, [record(1, { attempt: "attempt-2", message: "second attempt", ts: "2026-11-04T10:00:00.000Z" })], "attempt-2");

    const view = await loadLogsConsoleView({ source: fixture.source });
    expect(view.state).toBe("ready");
    expect(view.tasks).toHaveLength(1);
    expect(view.tasks[0]).toMatchObject({
      companyDigest: COMPANY,
      project: LOCATION.project,
      taskShortId: LOCATION.taskShortId,
    });
    expect(view.tasks[0]?.attempts.map((attempt) => attempt.attempt).sort()).toEqual(["attempt-1", "attempt-2"]);
    expect(view.selected.taskShortId).toBe(LOCATION.taskShortId);
    expect(view.selected.attempt).toBe("attempt-2");
    expect(view.lines.map((line) => line.message)).toEqual(["second attempt"]);
    expect(view.context).toMatchObject({
      path: expect.stringContaining("attempt-2/worker.jsonl"),
      lines: 1,
    });
    expect(view.nextOffset).toBeGreaterThan(0);
    expect(view.eof).toBe(true);
    expect(view.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
  });

  it("applies level, keyword and time filters and keeps the offset for pagination", async () => {
    const fixture = await setup();
    await write(fixture, [
      record(1, { message: "step started" }),
      record(2, { level: "warn", message: "slow step" }),
      record(3, { level: "error", message: "step failed: timeout" }),
      record(4, { level: "error", message: "cleanup done" }),
    ]);
    const view = await loadLogsConsoleView({
      source: fixture.source,
      query: { level: "error", keyword: "timeout" },
    });
    expect(view.filters).toMatchObject({ level: "error", keyword: "timeout" });
    expect(view.lines.map((line) => line.seq)).toEqual([3]);

    const timeFiltered = await loadLogsConsoleView({
      source: fixture.source,
      query: { from: "2026-11-04T09:00:03.000Z", to: "2026-11-04T09:00:04.000Z" },
    });
    expect(timeFiltered.lines.map((line) => line.seq)).toEqual([3, 4]);

    const firstPage = await loadLogsConsoleView({ source: fixture.source, query: { limit: "2" } });
    expect(firstPage.lines.map((line) => line.seq)).toEqual([1, 2]);
    expect(firstPage.eof).toBe(false);
    const secondPage = await loadLogsConsoleView({
      source: fixture.source,
      query: { offset: String(firstPage.nextOffset), limit: "2" },
    });
    expect(secondPage.lines.map((line) => line.seq)).toEqual([3, 4]);
    expect(secondPage.eof).toBe(true);
  });

  it("returns not_found for unknown task or attempt while keeping the tree", async () => {
    const fixture = await setup();
    await write(fixture, [record(1)]);
    const missingTask = await loadLogsConsoleView({ source: fixture.source, query: { task: "HT999999" } });
    expect(missingTask.state).toBe("not_found");
    expect(missingTask.errorCode).toBe("gateway_logs_task_not_found");
    expect(missingTask.tasks.length).toBeGreaterThan(0);

    const missingAttempt = await loadLogsConsoleView({ source: fixture.source, query: { attempt: "attempt-9" } });
    expect(missingAttempt.state).toBe("not_found");
    expect(missingAttempt.errorCode).toBe("gateway_logs_attempt_not_found");
  });

  it("returns an error state for invalid filters instead of throwing", async () => {
    const fixture = await setup();
    await write(fixture, [record(1)]);
    for (const query of [
      { level: "fatal" },
      { from: "not-a-time" },
      { keyword: "x".repeat(300) },
      { offset: "-1" },
      { limit: "9999" },
    ]) {
      const view = await loadLogsConsoleView({ source: fixture.source, query });
      expect(view.state).toBe("error");
      expect(view.errorCode).toBe("gateway_logs_filter_invalid");
    }
  });

  it("rescans the shared logs root on every view load unless disabled", async () => {
    const fixture = await setup();
    const scan = vi.fn(fixture.source.scan);
    const source = { ...fixture.source, scan };
    await write(fixture, [record(1)]);
    await loadLogsConsoleView({ source });
    expect(scan).toHaveBeenCalledTimes(1);
    await loadLogsConsoleView({ source, scan: false });
    expect(scan).toHaveBeenCalledTimes(1);
  });
});
