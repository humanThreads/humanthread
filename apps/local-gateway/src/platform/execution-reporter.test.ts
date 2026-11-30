import { generateKeyPairSync, verify } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import type { GatewayDatabase } from "../persistence/sqlite";
import type { ExecutionReportStore, StoredExecutionReport } from "../worker/execution-report-store";
import { createExecutionPlatformReporter } from "./execution-reporter";
import { gatewayRequestBodyDigest, gatewayRequestSigningMessage } from "./registration";

const keys = generateKeyPairSync("ed25519");
const publicKey = keys.publicKey.export({ format: "pem", type: "spki" }).toString();

function database(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    database: {
      getMeta: (key: string) => values.get(key) ?? null,
      setMeta: (key: string, value: string) => values.set(key, value),
      transaction: <T>(operation: () => T) => operation(),
    } as GatewayDatabase,
  };
}

function report(overrides: Partial<StoredExecutionReport> = {}): StoredExecutionReport {
  return {
    id: "a".repeat(32),
    taskId: "task-1",
    slotId: "b".repeat(32),
    report: {
      kind: "result",
      agentRunId: "agent-run-1",
      loopRunId: "loop-run-1",
      loopNodeRunId: "node-run-1",
      loopNodeAttemptId: "attempt-1",
      attemptNo: 1,
      leaseGeneration: 2,
      result: {
        outcome: "success",
        output: { taskId: "task-1" },
        artifactRefs: ["artifacts/result.json"],
        effectReceipts: [{ effectId: "effect-1" }],
      },
    },
    ...overrides,
    createdAt: overrides.createdAt ?? "2026-10-31T12:00:00.000Z",
  };
}

describe("execution platform reporter", () => {
  it("forwards a complete result through a signed idempotent Gateway event", async () => {
    const state = database({
      "platform.nodeId": "c".repeat(32),
      "platform.companyId": "company-a",
      "platform.lastSequence": "7",
    });
    let captured: { url: URL; init: RequestInit } | null = null;
    const reporter = createExecutionPlatformReporter({
      database: state.database,
      reports: {} as ExecutionReportStore,
      apiBaseUrl: "https://platform.internal/ht-stage",
      privateKey: keys.privateKey,
      fetch: async (url, init) => {
        captured = { url: new URL(String(url)), init: init! };
        return Response.json({ ok: true, result: { accepted: 1, duplicates: 0, rejected: [] } });
      },
      now: () => new Date("2026-10-31T12:01:00.000Z"),
      nonce: () => "nonce-execution-report-1",
    });

    const stored = report();
    expect(stored.report.kind).toBe("result");
    await reporter.report({ taskId: "task-1", slotId: "b".repeat(32), stored });

    expect(state.values.get("platform.lastSequence")).toBe("8");
    expect(captured?.url.toString()).toBe("https://platform.internal/ht-stage/api/gateway/events");
    const headers = new Headers(captured?.init.headers);
    const body = String(captured?.init.body);
    expect(verify(
      null,
      Buffer.from(gatewayRequestSigningMessage({
        method: "POST",
        path: captured!.url.pathname,
        bodyDigest: gatewayRequestBodyDigest(body),
        timestamp: headers.get("x-gateway-timestamp") ?? "",
        nonce: headers.get("x-gateway-nonce") ?? "",
        sequence: Number(headers.get("x-gateway-sequence")),
      }), "utf8"),
      publicKey,
      Buffer.from(headers.get("x-gateway-signature") ?? "", "base64url"),
    )).toBe(true);
    expect(JSON.parse(body)).toMatchObject({
      companyId: "company-a",
      events: [{
        type: "task.completed",
        taskId: "task-1",
        payload: {
          executionState: "succeeded",
          result: {
            output: { taskId: "task-1" },
            artifactRefs: ["artifacts/result.json"],
            effectReceipts: [{ effectId: "effect-1" }],
          },
        },
      }],
    });
  });

  it("reserves a distinct platform sequence per event under concurrent reports", async () => {
    const state = database({
      "platform.nodeId": "c".repeat(32),
      "platform.companyId": "company-a",
      "platform.lastSequence": "7",
    });
    const sequences: number[] = [];
    const reporter = createExecutionPlatformReporter({
      database: state.database,
      reports: {} as ExecutionReportStore,
      apiBaseUrl: "https://platform.internal",
      privateKey: keys.privateKey,
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { events: Array<{ sequence: number }> };
        sequences.push(body.events[0].sequence);
        return Response.json({ ok: true, result: { accepted: 1, duplicates: 0, rejected: [] } });
      },
    });

    await Promise.all([
      reporter.report({ taskId: "task-1", slotId: "b".repeat(32), stored: report({ id: "d".repeat(32) }) }),
      reporter.report({ taskId: "task-1", slotId: "b".repeat(32), stored: report({ id: "e".repeat(32) }) }),
    ]);

    expect(sequences.sort((left, right) => left - right)).toEqual([8, 9]);
    expect(state.values.get("platform.lastSequence")).toBe("9");
  });

  it("fails closed without advancing the platform sequence when delivery is rejected", async () => {
    const state = database({
      "platform.nodeId": "c".repeat(32),
      "platform.companyId": "company-a",
      "platform.lastSequence": "7",
    });
    const reporter = createExecutionPlatformReporter({
      database: state.database,
      reports: {} as ExecutionReportStore,
      apiBaseUrl: "https://platform.internal",
      privateKey: keys.privateKey,
      fetch: async () => Response.json({ ok: false, errorCode: "rejected" }, { status: 409 }),
    });

    await expect(reporter.report({ taskId: "task-1", slotId: "b".repeat(32), stored: report() }))
      .rejects.toMatchObject({ code: "gateway_execution_report_delivery_failed" });
    expect(state.values.get("platform.lastSequence")).toBe("8");
  });
});
