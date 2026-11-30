import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { initializeGatewayRuntime } from "../bootstrap/runtime";
import type { WorkerLogRecord } from "./types";
import { createWorkerLogWriter } from "./writer";

const LOCATION = {
  companyDigest: "c".repeat(32),
  project: "delivery-platform",
  taskShortId: "HT100143",
  attempt: "attempt-1",
} as const;

const paths: string[] = [];

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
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

describe("gateway runtime logs hook", () => {
  it("mounts the read-only log index and serves the console view from shared storage", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-gateway-logs-runtime-"));
    paths.push(root);
    const logsRoot = join(root, "logs");
    await mkdir(logsRoot, { recursive: true });

    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      logsRoot,
      maintenance: async () => ({ mode: "normal" }),
    });
    try {
      expect(runtime.logs.source.logsRoot).toBe(logsRoot);
      const empty = await runtime.logs.loadView();
      expect(empty).toMatchObject({ state: "empty", logsRoot });

      const writer = createWorkerLogWriter({ ...LOCATION, logsRoot });
      await writer.append([record(1), record(2)]);
      await writer.close();

      const view = await runtime.logs.loadView({ task: "HT100143" });
      expect(view.state).toBe("ready");
      expect(view.selected).toMatchObject({ taskShortId: "HT100143", attempt: "attempt-1" });
      expect(view.lines.map((line) => line.message)).toEqual(["line 1", "line 2"]);
      expect(view.context?.path).toBe(writer.path);
      expect(view.eof).toBe(true);

      const resumed = createWorkerLogWriter({ ...LOCATION, logsRoot });
      await resumed.append(record(3, { message: "line 3" }));
      await resumed.close();
      const tail = await runtime.logs.loadView({
        task: "HT100143",
        attempt: "attempt-1",
        offset: String(view.nextOffset),
      });
      expect(tail.lines.map((line) => line.message)).toEqual(["line 3"]);
      expect(tail.nextOffset).toBeGreaterThan(view.nextOffset);
    } finally {
      runtime.close();
    }
  });

  it("keeps the console usable when the logs mount is missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-gateway-logs-missing-"));
    paths.push(root);
    const runtime = await initializeGatewayRuntime({
      dataDir: root,
      installationId: "installation-1",
      companyId: "company-a",
      logsRoot: join(root, "no-such-logs-mount"),
      maintenance: async () => ({ mode: "normal" }),
    });
    try {
      const view = await runtime.logs.loadView();
      expect(view.state).toBe("unavailable");
      expect(view.errorCode).toBe("gateway_logs_root_unavailable");
    } finally {
      runtime.close();
    }
  });
});
