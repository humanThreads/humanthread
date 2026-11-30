import { describe, expect, it, vi } from "vitest";

import type { LogsConsoleQuery, ManagementLogsView } from "../logs/console-view";
import {
  acceptsLogsJson,
  loadManagementLogsView,
  readLogsConsoleQuery,
} from "./management-logs";

function logsView(overrides: Partial<ManagementLogsView> = {}): ManagementLogsView {
  return {
    state: "ready",
    errorCode: null,
    logsRoot: "/logs",
    tasks: [
      {
        companyDigest: "b".repeat(32),
        project: "交付平台",
        taskShortId: "HT100143",
        lines: 2,
        lastTs: "2026-11-04T09:00:02.000Z",
        attempts: [{
          attempt: "attempt-1",
          lines: 2,
          bytes: 512,
          firstTs: "2026-11-04T09:00:01.000Z",
          lastTs: "2026-11-04T09:00:02.000Z",
          path: `/logs/${"b".repeat(32)}/交付平台/HT100143/attempt-1/worker.jsonl`,
        }],
      },
      {
        companyDigest: "b".repeat(32),
        project: "营销平台",
        taskShortId: "HT100144",
        lines: 1,
        lastTs: "2026-11-04T09:00:03.000Z",
        attempts: [{
          attempt: "attempt-1",
          lines: 1,
          bytes: 256,
          firstTs: "2026-11-04T09:00:03.000Z",
          lastTs: "2026-11-04T09:00:03.000Z",
          path: `/logs/${"b".repeat(32)}/营销平台/HT100144/attempt-1/worker.jsonl`,
        }],
      },
    ],
    selected: { project: "交付平台", taskShortId: "HT100143", attempt: "attempt-1" },
    attempts: [],
    lines: [{
      offset: 0,
      size: 128,
      seq: 1,
      ts: "2026-11-04T09:00:01.000Z",
      level: "info",
      stream: "stdout",
      message: "worker started",
      redacted: false,
    }],
    offset: 0,
    nextOffset: 0,
    eof: true,
    filters: { level: null, keyword: null, from: null, to: null },
    context: null,
    generatedAt: "2026-11-04T09:05:00.000Z",
    ...overrides,
  };
}

function fakeLogs(first: ManagementLogsView, second?: ManagementLogsView) {
  const calls: (LogsConsoleQuery | undefined)[] = [];
  const loadView = vi.fn(async (query?: LogsConsoleQuery) => {
    calls.push(query);
    return calls.length === 1 ? first : second ?? first;
  });
  return { loadView, calls };
}

describe("management log console projection", () => {
  it("maps project/task/attempt/level/keyword/since/until query aliases", () => {
    const url = new URL(
      "https://gateway.example/management/logs?project=%E4%BA%A4%E4%BB%98%E5%B9%B3%E5%8F%B0&task=HT100143&attempt=attempt-1&level=error&keyword=boom&since=2026-11-04T09:00:00.000Z&until=2026-11-04T10:00:00.000Z&offset=10&limit=20",
    );
    expect(readLogsConsoleQuery(url)).toEqual({
      project: "交付平台",
      query: {
        task: "HT100143",
        attempt: "attempt-1",
        level: "error",
        keyword: "boom",
        from: "2026-11-04T09:00:00.000Z",
        to: "2026-11-04T10:00:00.000Z",
        offset: "10",
        limit: "20",
      },
    });
  });

  it("reloads the selected task when a project filter narrows the tree", async () => {
    const first = logsView();
    const narrowed = logsView({
      selected: { project: "营销平台", taskShortId: "HT100144", attempt: "attempt-1" },
      lines: [{
        offset: 0,
        size: 64,
        seq: 1,
        ts: "2026-11-04T09:00:03.000Z",
        level: "warn",
        stream: "stdout",
        message: "marketing task",
        redacted: false,
      }],
    });
    const logs = fakeLogs(first, narrowed);
    const view = await loadManagementLogsView({
      logs,
      url: new URL("https://gateway.example/management/logs?project=营销平台"),
    });

    expect(logs.calls).toHaveLength(2);
    expect(logs.calls[1]).toMatchObject({ task: "HT100144" });
    expect(view.tasks.map((task) => task.project)).toEqual(["营销平台"]);
    expect(view.lines[0]?.message).toBe("marketing task");
  });

  it("reports a project that has no indexed task instead of showing another project", async () => {
    const logs = fakeLogs(logsView());
    const view = await loadManagementLogsView({
      logs,
      url: new URL("https://gateway.example/management/logs?project=不存在的项目"),
    });

    expect(logs.calls).toHaveLength(1);
    expect(view.state).toBe("not_found");
    expect(view.errorCode).toBe("gateway_logs_project_not_found");
    expect(view.tasks).toEqual([]);
    expect(view.lines).toEqual([]);
  });

  it("keeps index-level states and never invents log lines", async () => {
    const unavailable = logsView({
      state: "unavailable",
      errorCode: "gateway_logs_root_unavailable",
      tasks: [],
      lines: [],
      context: null,
    });
    const logs = fakeLogs(unavailable);
    const view = await loadManagementLogsView({
      logs,
      url: new URL("https://gateway.example/management/logs"),
    });
    expect(view.state).toBe("unavailable");
    expect(view.errorCode).toBe("gateway_logs_root_unavailable");
    expect(view.lines).toEqual([]);
  });

  it("recognises JSON log requests", () => {
    expect(acceptsLogsJson("application/json", null)).toBe(true);
    expect(acceptsLogsJson("application/json, text/html", null)).toBe(false);
    expect(acceptsLogsJson("text/html", "json")).toBe(true);
    expect(acceptsLogsJson("text/html", null)).toBe(false);
    expect(acceptsLogsJson("*/*", null)).toBe(false);
  });
});
