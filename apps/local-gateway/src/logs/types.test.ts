import { describe, expect, it } from "vitest";

import {
  deriveLogLineId,
  parseWorkerLogRecord,
  workerLogFilePath,
  type WorkerLogRecord,
} from "./types";

const COMPANY = "a".repeat(32);

function record(overrides: Partial<WorkerLogRecord> = {}): WorkerLogRecord {
  return {
    seq: 1,
    ts: "2026-11-04T09:00:00.000Z",
    level: "info",
    stream: "stdout",
    attempt: "attempt-1",
    message: "worker started",
    ...overrides,
  };
}

describe("WorkerLogRecord", () => {
  it("parses a valid record and keeps optional fields", () => {
    expect(parseWorkerLogRecord(record({ fields: { model: "gpt-5.2" }, redacted: true }))).toEqual({
      seq: 1,
      ts: "2026-11-04T09:00:00.000Z",
      level: "info",
      stream: "stdout",
      attempt: "attempt-1",
      message: "worker started",
      fields: { model: "gpt-5.2" },
      redacted: true,
    });
  });

  it("rejects records with unstable or invalid values", () => {
    expect(parseWorkerLogRecord({ ...record(), level: "fatal" })).toBeNull();
    expect(parseWorkerLogRecord({ ...record(), stream: "stdio" })).toBeNull();
    expect(parseWorkerLogRecord({ ...record(), seq: -1 })).toBeNull();
    expect(parseWorkerLogRecord({ ...record(), seq: 1.5 })).toBeNull();
    expect(parseWorkerLogRecord({ ...record(), ts: "2026-11-04 09:00:00" })).toBeNull();
    expect(parseWorkerLogRecord({ ...record(), attempt: "" })).toBeNull();
    expect(parseWorkerLogRecord({ ...record(), message: 42 })).toBeNull();
    expect(parseWorkerLogRecord({ ...record(), fields: [] })).toBeNull();
    expect(parseWorkerLogRecord(null)).toBeNull();
    expect(parseWorkerLogRecord("not-a-record")).toBeNull();
  });

  it("truncates over-long messages with a stable marker", () => {
    const parsed = parseWorkerLogRecord(record({ message: "x".repeat(40_000) }));
    expect(parsed).not.toBeNull();
    expect(parsed!.message.length).toBeLessThanOrEqual(16_384);
    expect(parsed!.message.endsWith("[truncated]")).toBe(true);
  });
});

describe("deriveLogLineId", () => {
  it("derives a stable lowercase MD5 id of 32 characters", () => {
    const first = deriveLogLineId({ path: "/logs/a/example/HT100143/attempt-1/worker.jsonl", offset: 0, seq: 1 });
    const second = deriveLogLineId({ path: "/logs/a/example/HT100143/attempt-1/worker.jsonl", offset: 0, seq: 1 });
    expect(first).toMatch(/^[a-f0-9]{32}$/u);
    expect(second).toBe(first);
    expect(deriveLogLineId({ path: "/logs/a/example/HT100143/attempt-1/worker.jsonl", offset: 10, seq: 2 }))
      .not.toBe(first);
  });
});

describe("workerLogFilePath", () => {
  it("builds the shared-storage path from validated segments", () => {
    expect(workerLogFilePath({
      root: "/logs",
      companyDigest: COMPANY,
      project: "delivery-platform",
      taskShortId: "HT100143",
      attempt: "attempt-2",
    })).toBe(`/logs/${COMPANY}/delivery-platform/HT100143/attempt-2/worker.jsonl`);
  });

  it("rejects path traversal and malformed segments with a stable error code", () => {
    for (const location of [
      { project: "../escape" },
      { project: "Upper" },
      { project: "" },
      { taskShortId: "../../x" },
      { attempt: "../attempt-1" },
      { companyDigest: "NOT-A-MD5" },
      { root: "relative/logs" },
    ]) {
      try {
        workerLogFilePath({
          root: "/logs",
          companyDigest: COMPANY,
          project: "delivery-platform",
          taskShortId: "HT100143",
          attempt: "attempt-1",
          ...location,
        });
        throw new Error("expected workerLogFilePath to reject invalid segment");
      } catch (error) {
        expect((error as { code?: string }).code).toBe("gateway_logs_path_invalid");
      }
    }
  });
});
