import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_RECONNECT_BACKOFF_MS,
  reconnectWorkerEndpoints,
} from "./reconnect";

const SESSIONS = [
  { taskId: "task-1", workerSessionId: "worker-session-1", slotId: "slot-1", taskPath: "/data/project/HT1" },
  { taskId: "task-2", workerSessionId: "worker-session-2", slotId: "slot-2", taskPath: "/data/project/HT2" },
] as const;

function endpoint(id: string, url: string) {
  return { id, url };
}

describe("worker endpoint reconnect after failover", () => {
  it("reconnects multiple endpoints in leader-hint order without restarting sessions", async () => {
    const attempts: Array<{ endpointId: string; attempt: number }> = [];
    const waits: number[] = [];
    const sessionsBefore = JSON.stringify(SESSIONS);

    const result = await reconnectWorkerEndpoints({
      endpoints: [
        endpoint("endpoint-a1", "http://192.0.2.10:43180"),
        endpoint("endpoint-a2", "http://192.0.2.10:43180"),
        endpoint("endpoint-a3", "http://192.0.2.10:43180"),
      ],
      currentLeaderHint: { nodeId: "node-a2", endpointUrl: "http://192.0.2.10:43180" },
      sessions: SESSIONS,
      connect: vi.fn(async ({ endpoint: target, attempt }) => {
        attempts.push({ endpointId: target.id, attempt });
        // The first attempt against A1 fails; retries must use the backoff.
        if (target.id === "endpoint-a1" && attempt === 1) throw new Error("connection refused");
      }),
      wait: vi.fn(async (ms: number) => {
        waits.push(ms);
      }),
    });

    // 当前 leader hint 端点优先，其余端点保持输入顺序；失败端点按退避重试。
    expect(attempts.map(({ endpointId }) => endpointId)).toEqual([
      "endpoint-a2",
      "endpoint-a1",
      "endpoint-a1",
      "endpoint-a3",
    ]);
    expect(waits).toEqual([1_000]);
    expect(result.sessionsRestarted).toBe(0);
    expect(result.connected.map(({ endpoint }) => endpoint.id)).toEqual([
      "endpoint-a2",
      "endpoint-a1",
      "endpoint-a3",
    ]);
    // The task sessions are byte-for-byte identical: reconnect only rebuilds sockets.
    expect(JSON.stringify(SESSIONS)).toBe(sessionsBefore);
    expect(result.sessions).toEqual(SESSIONS);
  });

  it("applies the documented backoff sequence and reports unreachable endpoints", async () => {
    const waits: number[] = [];
    const result = await reconnectWorkerEndpoints({
      endpoints: [endpoint("endpoint-a1", "http://192.0.2.10:43180")],
      connect: vi.fn(async () => {
        throw new Error("still unreachable");
      }),
      wait: vi.fn(async (ms: number) => {
        waits.push(ms);
      }),
    });

    expect(waits).toEqual([...DEFAULT_RECONNECT_BACKOFF_MS]);
    expect(result.sessionsRestarted).toBe(0);
    expect(result.connected).toEqual([]);
    expect(result.failed).toEqual([
      { endpoint: endpoint("endpoint-a1", "http://192.0.2.10:43180"), attempts: DEFAULT_RECONNECT_BACKOFF_MS.length + 1 },
    ]);
  });

  it("keeps the leader hint first even when its endpoint is listed last", async () => {
    const order: string[] = [];
    const result = await reconnectWorkerEndpoints({
      endpoints: [
        endpoint("endpoint-a1", "http://192.0.2.10:43180"),
        endpoint("endpoint-a2", "http://192.0.2.10:43180"),
      ],
      currentLeaderHint: { nodeId: "node-a2", endpointUrl: "http://192.0.2.10:43180" },
      connect: vi.fn(async ({ endpoint: target }) => {
        order.push(target.id);
      }),
      wait: vi.fn(async () => undefined),
    });
    expect(order).toEqual(["endpoint-a2", "endpoint-a1"]);
    expect(result.connected.map(({ endpoint }) => endpoint.id)).toEqual(["endpoint-a2", "endpoint-a1"]);
  });

  it("does not restart task sessions even when every endpoint is unreachable", async () => {
    const sessionsSnapshot = structuredClone(SESSIONS);
    const result = await reconnectWorkerEndpoints({
      endpoints: [
        endpoint("endpoint-a1", "http://192.0.2.10:43180"),
        endpoint("endpoint-a2", "http://192.0.2.10:43180"),
      ],
      sessions: SESSIONS,
      backoffMs: [10, 20],
      connect: vi.fn(async () => {
        throw new Error("network partition");
      }),
      wait: vi.fn(async () => undefined),
    });
    expect(result.sessionsRestarted).toBe(0);
    expect(result.sessions).toEqual(sessionsSnapshot);
    expect(result.failed).toHaveLength(2);
    expect(result.failed.every(({ attempts }) => attempts === 3)).toBe(true);
  });

  it("validates endpoints and backoff configuration", async () => {
    await expect(reconnectWorkerEndpoints({
      endpoints: [],
      connect: vi.fn(async () => undefined),
      wait: vi.fn(async () => undefined),
    })).rejects.toMatchObject({ code: "gateway_state_invalid" });
    await expect(reconnectWorkerEndpoints({
      endpoints: [endpoint("endpoint-a1", "http://192.0.2.10:43180")],
      backoffMs: [0],
      connect: vi.fn(async () => undefined),
      wait: vi.fn(async () => undefined),
    })).rejects.toMatchObject({ code: "gateway_state_invalid" });
  });
});
