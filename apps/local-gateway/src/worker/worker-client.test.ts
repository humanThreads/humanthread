import { describe, expect, it } from "vitest";

import { createGatewayWorkerClient } from "./worker-client";

describe("local gateway Worker client", () => {
  it("claims a validated GatewayAssignment and sends checkpoint, heartbeat and completion", async () => {
    const assignment = {
      version: 1 as const,
      taskId: "task-1",
      slotId: "a".repeat(32),
      taskShortId: "HT100001",
      taskPath: "/data/humanthread/HT100001",
      modelEntry: "https://gateway.internal/v1",
      capabilities: ["command.execute"],
      checkpointRef: "checkpoints/attempt-1.json",
    };
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const client = createGatewayWorkerClient({
      endpoint: "https://gateway.internal",
      workerSessionToken: "worker-session-fixture",
      fetch: async (input, init) => {
        const url = String(input);
        requests.push({ url, init: init ?? {} });
        if (url.endsWith("/worker/claim")) return Response.json({ assignment });
        return Response.json({ ok: true });
      },
    });

    await expect(client.claim()).resolves.toEqual(assignment);
    await client.checkpoint({
      slotId: assignment.slotId,
      taskId: assignment.taskId,
      checkpointRef: "checkpoints/attempt-2.json",
      checkpoint: { phase: "working" },
      fencingEpoch: 3,
    });
    await client.heartbeat({ slotId: assignment.slotId, taskId: assignment.taskId, fencingEpoch: 3 });
    await client.complete({ slotId: assignment.slotId, taskId: assignment.taskId, fencingEpoch: 3, outcome: "success" });

    expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
      "/worker/claim",
      "/worker/checkpoint",
      "/worker/heartbeat",
      "/worker/complete",
    ]);
    for (const request of requests) {
      expect(new Headers(request.init.headers).get("authorization")).toBe("Bearer worker-session-fixture");
      expect(new Headers(request.init.headers).get("content-type")).toBe("application/json");
    }
  });

  it("fails closed when the gateway returns lease or storage implementation fields", async () => {
    const client = createGatewayWorkerClient({
      endpoint: "https://gateway.internal",
      workerSessionToken: "worker-session-fixture",
      fetch: async () => Response.json({
        assignment: {
          version: 1,
          taskId: "task-1",
          slotId: "a".repeat(32),
          taskShortId: "HT100001",
          taskPath: "/data/humanthread/HT100001",
          modelEntry: "https://gateway.internal/v1",
          capabilities: ["command.execute"],
          pvcName: "internal-storage",
        },
      }),
    });

    await expect(client.claim()).rejects.toMatchObject({ code: "gateway_assignment_invalid" });
  });
});
