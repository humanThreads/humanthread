import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createLogSpool } from "./spool";
import { createWorkerLogWriter } from "./writer";
import { workerLogFilePath, type WorkerLogRecord } from "./types";

const COMPANY = "a".repeat(32);
const LOCATION = {
  companyDigest: COMPANY,
  project: "delivery-platform",
  taskShortId: "HT100143",
  attempt: "attempt-1",
} as const;

let roots: string[] = [];

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "gateway-logs-writer-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  roots = [];
});

function record(seq: number, message: string, overrides: Partial<WorkerLogRecord> = {}): WorkerLogRecord {
  return {
    seq,
    ts: `2026-11-04T09:00:0${Math.min(seq, 9)}.000Z`,
    level: "info",
    stream: "stdout",
    attempt: LOCATION.attempt,
    message,
    ...overrides,
  };
}

describe("createWorkerLogWriter", () => {
  it("appends JSONL to the shared-storage path only after the bytes reach disk", async () => {
    const logsRoot = join(await tempRoot(), "logs");
    const writer = createWorkerLogWriter({ ...LOCATION, logsRoot });
    const line = record(1, "worker started", { fields: { step: 1 } });

    const result = await writer.append(line);
    expect(result.accepted).toBe(true);
    expect(result.spooled).toBe(false);
    expect(result.bytes).toBeGreaterThan(0);

    const path = workerLogFilePath({ ...LOCATION, root: logsRoot });
    expect(result.path).toBe(path);
    const content = await readFile(path, "utf8");
    expect(content.endsWith("\n")).toBe(true);
    expect(content.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(content.trim())).toMatchObject({
      seq: 1,
      level: "info",
      attempt: "attempt-1",
      message: "worker started",
      fields: { step: 1 },
    });
    const stats = writer.summary();
    expect(stats.records).toBe(1);
    expect(JSON.stringify(stats)).not.toContain("worker started");
    await writer.close();
  });

  it("redacts credentials before anything is persisted", async () => {
    const logsRoot = join(await tempRoot(), "logs");
    const writer = createWorkerLogWriter({ ...LOCATION, logsRoot });
    const result = await writer.append(record(1, "login token=ghp_abcdefghijklmnopqrstuvwxyz0123", {
      fields: { password: "hunter2", token: "sk-proj-abc123def456ghi789" },
    }));
    expect(result.accepted).toBe(true);
    const path = workerLogFilePath({ ...LOCATION, root: logsRoot });
    const content = await readFile(path, "utf8");
    expect(content).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123");
    expect(content).not.toContain("hunter2");
    expect(content).not.toContain("sk-proj-abc123def456ghi789");
    expect(content).toContain("[REDACTED]");
    expect(writer.summary().redactedRecords).toBe(1);
    await writer.close();
  });

  it("continues the sequence number after a gateway/worker restart", async () => {
    const logsRoot = join(await tempRoot(), "logs");
    const first = createWorkerLogWriter({ ...LOCATION, logsRoot });
    await first.append(record(1, "one"));
    await first.append(record(2, "two"));
    await first.close();

    const resumed = createWorkerLogWriter({ ...LOCATION, logsRoot });
    const result = await resumed.append({ ...record(3, "three"), seq: 0 });
    expect(result.seq).toBe(3);
    await resumed.close();

    const path = workerLogFilePath({ ...LOCATION, root: logsRoot });
    const lines = (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.map((line) => line.seq)).toEqual([1, 2, 3]);
  });

  it("spools when /logs is not writable and still accepts the record", async () => {
    const root = await tempRoot();
    const blockedRoot = join(root, "logs");
    await writeFile(blockedRoot, "not a directory", "utf8");
    const writer = createWorkerLogWriter({
      ...LOCATION,
      logsRoot: blockedRoot,
      spoolRoot: join(root, "data", "logs-spool"),
    });

    const result = await writer.append(record(1, "offline line"));
    expect(result.accepted).toBe(true);
    expect(result.spooled).toBe(true);
    expect(result.spoolPath).toContain("logs-spool");
    expect(writer.summary().spooledRecords).toBe(1);
    expect(writer.summary().records).toBe(1);
    await writer.close();
  });

  it("fails with a stable code when neither /logs nor spool is available", async () => {
    const root = await tempRoot();
    const blockedRoot = join(root, "logs");
    await writeFile(blockedRoot, "not a directory", "utf8");
    const writer = createWorkerLogWriter({ ...LOCATION, logsRoot: blockedRoot });
    await expect(writer.append(record(1, "lost line"))).rejects.toMatchObject({
      code: "gateway_logs_write_failed",
    });
    await writer.close();
  });

  it("recovers spooled lines into /logs and keeps writing in order", async () => {
    const root = await tempRoot();
    const logsRoot = join(root, "logs");
    const blockedRoot = join(root, "blocked-logs");
    await writeFile(blockedRoot, "not a directory", "utf8");
    const writer = createWorkerLogWriter({
      ...LOCATION,
      logsRoot: blockedRoot,
      spoolRoot: join(root, "spool"),
    });
    await writer.append(record(1, "offline one"));
    await writer.append(record(2, "offline two"));
    expect(writer.summary().spooledRecords).toBe(2);

    // /logs 恢复：把写不了的文件挪开，再让 worker 搬运 spool 并继续写。
    await rm(blockedRoot, { force: true });
    await writeFile(join(root, "placeholder"), "", "utf8");
    const recoveryWriter = createWorkerLogWriter({ ...LOCATION, logsRoot, spoolRoot: join(root, "spool") });
    const moved = await recoveryWriter.drainSpool();
    expect(moved).toMatchObject({ moved: 1, failed: 0 });

    const third = await recoveryWriter.append(record(3, "online three"));
    expect(third.spooled).toBe(false);
    await recoveryWriter.close();

    const path = workerLogFilePath({ ...LOCATION, root: logsRoot });
    const lines = (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.map((line: { seq: number }) => line.seq)).toEqual([1, 2, 3]);
    expect(lines.map((line: { message: string }) => line.message)).toEqual([
      "offline one",
      "offline two",
      "online three",
    ]);
  });

  it("rejects path traversal and malformed records with stable codes", async () => {
    const logsRoot = join(await tempRoot(), "logs");
    expect(() => createWorkerLogWriter({ ...LOCATION, logsRoot, project: "../escape" }))
      .toThrowError(expect.objectContaining({ code: "gateway_logs_path_invalid" }));

    const writer = createWorkerLogWriter({ ...LOCATION, logsRoot });
    await expect(writer.append({ ...record(1, "bad"), level: "fatal" as never }))
      .rejects.toMatchObject({ code: "gateway_logs_record_invalid" });
    await expect(writer.append(record(1, "wrong attempt", { attempt: "attempt-9" })))
      .rejects.toMatchObject({ code: "gateway_logs_record_invalid" });
    await writer.close();
  });

  it("drains the spool through the spool module as well", async () => {
    const root = await tempRoot();
    const spool = createLogSpool({ spoolRoot: join(root, "spool") });
    await spool.append({ relativePath: `${COMPANY}/delivery-platform/HT100143/attempt-1/worker.jsonl`, content: "line\n" });
    const result = await spool.drain({ logsRoot: join(root, "logs") });
    expect(result).toMatchObject({ moved: 1, failed: 0 });
    const target = workerLogFilePath({ ...LOCATION, root: join(root, "logs") });
    expect(await readFile(target, "utf8")).toBe("line\n");
  });
});
