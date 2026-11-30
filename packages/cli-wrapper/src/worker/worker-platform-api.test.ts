import { describe, expect, it, vi } from "vitest";

import { createWorkerPlatformApi } from "./worker-platform-api";
import { parseWorkerExecutionSnapshot } from "./worker-runtime";

const PROCESS_EPOCH = "9".repeat(32);

describe("Linux Worker platform API", () => {
  it("sends its own process generation with every heartbeat", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true, result: {} }));
    const api = createWorkerPlatformApi({ platformUrl: "https://www.humanthread.cn", poolToken: "htwp_bootstrap_value", fetch });
    const session = { poolId: "a".repeat(32), sessionToken: "htwps_session" };

    await api.heartbeat(session, {
      agentRunId: "agent_run_1",
      leaseGeneration: 4,
    } as never, { processEpoch: PROCESS_EPOCH });

    expect(fetch).toHaveBeenCalledWith(
      "https://www.humanthread.cn/api/worker-pools/assignments/agent_run_1/heartbeat",
      expect.objectContaining({
        body: expect.stringContaining(`"processEpoch":"${PROCESS_EPOCH}"`),
      }),
    );
  });

  it("acknowledges a TUI page callback with the worker session identity", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({
      ok: true,
      result: { status: "running", loopRunId: "loop_run_1", loopNodeRunId: "node_run_1" },
    }));
    const api = createWorkerPlatformApi({ platformUrl: "https://www.humanthread.cn", poolToken: "htwp_bootstrap_value", fetch });
    if (!api.acknowledgeTuiPageCallback) throw new Error("page callback acknowledgement unavailable");

    await expect(api.acknowledgeTuiPageCallback(
      { poolId: "a".repeat(32), sessionToken: "htwps_session" },
      {
        agentRunId: "agent_run_1",
        interactionId: "b".repeat(32),
        submissionId: "submission_1",
        leaseGeneration: 3,
        commandId: "tui-page-callback:submission_1",
      },
    )).resolves.toEqual({ status: "running", loopRunId: "loop_run_1", loopNodeRunId: "node_run_1" });
    expect(fetch).toHaveBeenCalledWith(
      "https://www.humanthread.cn/api/worker-pools/assignments/agent_run_1/tui-page-callbacks/acknowledge",
      expect.objectContaining({
        headers: expect.objectContaining({ "x-worker-pool-session": "htwps_session" }),
        body: JSON.stringify({
          poolId: "a".repeat(32),
          leaseGeneration: 3,
          commandId: "tui-page-callback:submission_1",
          interactionId: "b".repeat(32),
          submissionId: "submission_1",
        }),
      }),
    );
  });

  it("uses the bootstrap token only for registration and the short-lived session for claims", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        poolId: "a".repeat(32), sessionId: "b".repeat(32), sessionToken: "htwps_session", expiresAt: "2026-08-24T08:15:00.000Z",
      }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: { assignment: null } }));
    const api = createWorkerPlatformApi({
      platformUrl: "https://www.humanthread.cn/",
      poolToken: "htwp_bootstrap_value",
      fetch,
    });

    const pluginCapabilities = [{
      packageId: "io.humanthread.examples.video-trim",
      version: "0.1.0",
      digest: `sha256:${"c".repeat(64)}`,
      nodeType: "io.humanthread.examples.video.trim@1",
      protocolVersion: 1 as const,
      isolation: [{ engine: "linux_netns" as const, network: "none" as const, healthy: true }],
      healthy: true,
    }];
    const session = await api.register({
      instanceId: "worker-1",
      poolName: "disaster-gpu",
      capabilities: { gpu: true, humanthreadEnvironmentConfigurationVersion: 7 },
      pluginCapabilities,
      resources: { cpu: 8, memoryMb: 16_384, gpu: 1, diskMb: 102_400 },
      assetKinds: ["text", "image", "video"],
      secretScopes: ["project", "company"],
      networkPolicies: [{
        engine: "linux_netns",
        network: "allowlisted",
        targets: [{ host: "models.internal.example", port: 443, protocol: "https" }],
      }],
      requestedConcurrency: 2,
      processEpoch: PROCESS_EPOCH,
    });
    await api.claim(session);

    expect(fetch).toHaveBeenNthCalledWith(1, "https://www.humanthread.cn/api/worker-pools/register", expect.objectContaining({
      headers: expect.objectContaining({ "x-worker-pool-token": "htwp_bootstrap_value" }),
      body: JSON.stringify({
        instanceId: "worker-1",
        poolName: "disaster-gpu",
        capabilities: { gpu: true, humanthreadEnvironmentConfigurationVersion: 7 },
        pluginCapabilities,
        resources: { cpu: 8, memoryMb: 16_384, gpu: 1, diskMb: 102_400 },
        assetKinds: ["text", "image", "video"],
        secretScopes: ["project", "company"],
        networkPolicies: [{
          engine: "linux_netns",
          network: "allowlisted",
          targets: [{ host: "models.internal.example", port: 443, protocol: "https" }],
        }],
        requestedConcurrency: 2,
        processEpoch: PROCESS_EPOCH,
      }),
    }));
    expect(fetch).toHaveBeenNthCalledWith(2, "https://www.humanthread.cn/api/worker-pools/claim", expect.objectContaining({
      headers: expect.objectContaining({ "x-worker-pool-session": "htwps_session" }),
      body: JSON.stringify({ poolId: "a".repeat(32), acceptAssignments: true }),
    }));
    expect(JSON.stringify(fetch.mock.calls[1])).not.toContain("htwp_bootstrap_value");
  });

  it("downloads a plugin archive by assignment and package version with the pool session", async () => {
    const body = new Uint8Array([80, 75, 3, 4]);
    const fetch = vi.fn().mockResolvedValue(new Response(body, {
      status: 200,
      headers: { "content-type": "application/vnd.humanthread.plugin+zip" },
    }));
    const api = createWorkerPlatformApi({ platformUrl: "https://www.humanthread.cn", poolToken: "htwp_bootstrap_value", fetch });

    await expect(api.downloadPluginPackage!(
      { poolId: "a".repeat(32), sessionToken: "htwps_session" },
      { agentRunId: "agent_run_1", packageVersionId: "c".repeat(32) },
    )).resolves.toEqual(body);

    expect(fetch).toHaveBeenCalledWith(
      `https://www.humanthread.cn/api/worker-pools/assignments/agent_run_1/plugin-packages/${"c".repeat(32)}?poolId=${"a".repeat(32)}`,
      expect.objectContaining({
        method: "GET",
        headers: { "x-worker-pool-session": "htwps_session" },
      }),
    );
    expect(fetch.mock.calls[0]?.[0]).not.toContain("objectKey");
  });

  it("keeps the download deadline active while streaming the archive body", async () => {
    const fetch = vi.fn((_url: string, init?: RequestInit) => {
      const signal = init?.signal;
      return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          signal?.addEventListener("abort", () => controller.error(
            Object.assign(new Error("The operation was aborted"), { name: "AbortError" }),
          ));
        },
      }), { status: 200, headers: { "content-type": "application/vnd.humanthread.plugin+zip" } }));
    });
    const api = createWorkerPlatformApi({
      platformUrl: "https://www.humanthread.cn",
      poolToken: "htwp_bootstrap_value",
      fetch: fetch as unknown as typeof globalThis.fetch,
      requestTimeoutMs: 50,
    });

    await expect(api.downloadPluginPackage!(
      { poolId: "a".repeat(32), sessionToken: "htwps_session" },
      { agentRunId: "agent_run_1", packageVersionId: "c".repeat(32) },
    )).rejects.toMatchObject({ code: "provider_transport_timeout" });
  });

  it("preserves a retryable plugin storage error from the platform", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({
      ok: false,
      errorCode: "plugin_storage_unavailable",
      message: "Plugin package storage is temporarily unavailable",
    }, { status: 503 }));
    const api = createWorkerPlatformApi({ platformUrl: "https://www.humanthread.cn", poolToken: "htwp_bootstrap_value", fetch });

    await expect(api.downloadPluginPackage!(
      { poolId: "a".repeat(32), sessionToken: "htwps_session" },
      { agentRunId: "agent_run_1", packageVersionId: "c".repeat(32) },
    )).rejects.toMatchObject({ code: "plugin_storage_unavailable", status: 503 });
  });

  it("将 validation assignment 作为独立协议解析并仅发送确认", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        poolId: "a".repeat(32), sessionId: "b".repeat(32), sessionToken: "htwps_session", expiresAt: "2026-08-24T08:15:00.000Z",
      }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: { assignment: { id: "c".repeat(32), kind: "worker_validation", sideEffect: false } } }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: { completed: true, sideEffect: false } }));
    const api = createWorkerPlatformApi({ platformUrl: "https://www.humanthread.cn", poolToken: "htwp_bootstrap_value", fetch });
    const session = await api.register({ instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, processEpoch: PROCESS_EPOCH });
    const claimed = await api.claim(session);

    expect(claimed.assignment).toEqual({ id: "c".repeat(32), kind: "worker_validation", sideEffect: false });
    if (!claimed.assignment || !("kind" in claimed.assignment) || claimed.assignment.kind !== "worker_validation") throw new Error("expected validation assignment");
    if (!api.acknowledgeValidationChallenge) throw new Error("validation acknowledgement unavailable");
    await api.acknowledgeValidationChallenge(session, claimed.assignment);
    expect(fetch).toHaveBeenNthCalledWith(3,
      `https://www.humanthread.cn/api/worker-pools/validation-challenges/${"c".repeat(32)}/acknowledge`,
      expect.objectContaining({
        headers: expect.objectContaining({ "x-worker-pool-session": "htwps_session" }),
        body: JSON.stringify({ poolId: "a".repeat(32) }),
      }),
    );
  });

  it("keeps a taskless direct LiveSession when no business assignment is available", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        poolId: "a".repeat(32), sessionId: "b".repeat(32), sessionToken: "htwps_session", expiresAt: "2026-08-24T08:15:00.000Z",
      }))
      .mockResolvedValueOnce(Response.json({
        ok: true,
        result: {
          assignment: null,
          liveSession: {
            sessionId: "d".repeat(32),
            kind: "worker",
            target: { type: "worker_pool", workerPoolId: "a".repeat(32), displayName: "ht-agnet" },
            projectId: "project_1",
            taskId: null,
            executionPolicy: "direct",
            relayUrl: `wss://www.humanthread.cn/live-session/execution?sessionId=${"d".repeat(32)}`,
            authorization: "lst1.payload.signature",
            initialCols: 120,
            initialRows: 36,
            runtime: {
              endpoint: "https://model.example.com/v1",
              apiKey: "worker-model-key",
              model: "gpt-5.6-sol",
              reasoningEffort: "high",
            },
          },
        },
      }));
    const api = createWorkerPlatformApi({ platformUrl: "https://www.humanthread.cn", poolToken: "htwp_bootstrap_value", fetch });
    const session = await api.register({ instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, processEpoch: PROCESS_EPOCH });

    await expect(api.claim(session)).resolves.toMatchObject({
      assignment: null,
      liveSession: { sessionId: "d".repeat(32), executionPolicy: "direct" },
    });
  });

  it("passes validated project MCP servers and credentials to a taskless direct LiveSession", async () => {
    const projectMcpServers = [{
      id: "a".repeat(32),
      name: "lens",
      transport: "streamable_http",
      url: "http://lens.internal/mcp",
      authMode: "bearer",
      bearerTokenEnvVar: "HT_MCP_LENS_TOKEN",
      headerEnvVars: {},
      startupTimeoutSec: 30,
      toolTimeoutSec: 300,
      enabledTools: [],
      disabledTools: [],
    }];
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        poolId: "a".repeat(32), sessionId: "b".repeat(32), sessionToken: "htwps_session", expiresAt: "2026-08-24T08:15:00.000Z",
      }))
      .mockResolvedValueOnce(Response.json({
        ok: true,
        result: {
          assignment: null,
          liveSession: {
            sessionId: "d".repeat(32),
            kind: "worker",
            target: { type: "worker_pool", workerPoolId: "a".repeat(32), displayName: "ht-agnet" },
            projectId: "project_1",
            taskId: null,
            executionPolicy: "direct",
            relayUrl: `wss://www.humanthread.cn/live-session/execution?sessionId=${"d".repeat(32)}`,
            authorization: "lst1.payload.signature",
            initialCols: 120,
            initialRows: 36,
            runtime: {
              endpoint: "https://model.example.com/v1",
              apiKey: "worker-model-key",
              model: "gpt-5.6-sol",
              reasoningEffort: "high",
              projectMcpServers,
              projectMcpEnvironment: { HT_MCP_LENS_TOKEN: "mcp-secret-value" },
            },
          },
        },
      }));
    const api = createWorkerPlatformApi({ platformUrl: "https://www.humanthread.cn", poolToken: "htwp_bootstrap_value", fetch });
    const session = await api.register({ instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, processEpoch: PROCESS_EPOCH });

    const claimed = await api.claim(session);

    expect(claimed.liveSession?.runtime).toMatchObject({
      projectMcpServers,
      projectMcpEnvironment: { HT_MCP_LENS_TOKEN: "mcp-secret-value" },
    });
  });

  it("rejects a taskless direct LiveSession with malformed project MCP runtime data", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        poolId: "a".repeat(32), sessionId: "b".repeat(32), sessionToken: "htwps_session", expiresAt: "2026-08-24T08:15:00.000Z",
      }))
      .mockResolvedValueOnce(Response.json({
        ok: true,
        result: {
          assignment: null,
          liveSession: {
            sessionId: "d".repeat(32),
            kind: "worker",
            target: { type: "worker_pool", workerPoolId: "a".repeat(32), displayName: "ht-agnet" },
            projectId: "project_1",
            taskId: null,
            executionPolicy: "direct",
            relayUrl: `wss://www.humanthread.cn/live-session/execution?sessionId=${"d".repeat(32)}`,
            authorization: "lst1.payload.signature",
            initialCols: 120,
            initialRows: 36,
            runtime: {
              endpoint: "https://model.example.com/v1",
              apiKey: "worker-model-key",
              model: "gpt-5.6-sol",
              reasoningEffort: "high",
              projectMcpServers: [{ name: "lens" }],
            },
          },
        },
      }));
    const api = createWorkerPlatformApi({ platformUrl: "https://www.humanthread.cn", poolToken: "htwp_bootstrap_value", fetch });
    const session = await api.register({ instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, processEpoch: PROCESS_EPOCH });

    await expect(api.claim(session)).resolves.toEqual({ assignment: null });
  });

  it("serializes concurrent lifecycle events before sending the terminal result", async () => {
    let resolveFirstEvent: ((response: Response) => void) | undefined;
    let resolveSecondEvent: ((response: Response) => void) | undefined;
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        poolId: "a".repeat(32), sessionId: "b".repeat(32), sessionToken: "htwps_session", expiresAt: "2026-08-24T08:15:00.000Z",
      }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveFirstEvent = resolve; }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveSecondEvent = resolve; }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: { completed: true } }));
    const api = createWorkerPlatformApi({ platformUrl: "https://www.humanthread.cn", poolToken: "htwp_bootstrap_value", fetch });
    const session = await api.register({ instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, processEpoch: PROCESS_EPOCH });
    const event = (eventType: string, sequence: number) => ({
      agentRunId: "agent_run_1", loopRunId: "loop_run_1", loopNodeRunId: "node_run_1", loopNodeAttemptId: "attempt_1",
      attemptNo: 1, leaseGeneration: 2, sequence, eventType, occurredAt: "2026-08-24T08:00:00.000Z", payloadSummary: {},
    });
    const result = {
      agentRunId: "agent_run_1", loopRunId: "loop_run_1", loopNodeRunId: "node_run_1", loopNodeAttemptId: "attempt_1", attemptNo: 1, leaseGeneration: 2,
      result: { outcome: "success" as const, output: {}, artifactRefs: [], effectReceipts: [] },
    };

    const first = api.reportEvent(session, event("worker.app_server.notification", 1));
    const second = api.reportEvent(session, event("worker.stage.completed", 2));
    const completed = api.reportResult(session, result);

    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    resolveFirstEvent?.(Response.json({ ok: true, result: { acceptedThroughSequence: 1 } }));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    expect(fetch.mock.calls.slice(1).map(([, init]) => JSON.parse(String((init as RequestInit).body)))).toMatchObject([
      { events: [{ sequence: 1, eventType: "worker.app_server.notification" }] },
      { events: [{ sequence: 2, eventType: "worker.stage.completed" }] },
    ]);
    expect(fetch).toHaveBeenCalledTimes(3);
    resolveSecondEvent?.(Response.json({ ok: true, result: { acceptedThroughSequence: 2 } }));
    await Promise.all([first, second, completed]);

    expect(fetch.mock.calls.slice(1).map(([, init]) => JSON.parse(String((init as RequestInit).body)))).toMatchObject([
      { events: [{ sequence: 1, eventType: "worker.app_server.notification" }] },
      { events: [{ sequence: 2, eventType: "worker.stage.completed" }] },
      { result: { outcome: "success" } },
    ]);
  });

  it("preserves a persisted lifecycle sequence when replaying without a prior claim", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true, result: { acceptedThroughSequence: 5 } }));
    const api = createWorkerPlatformApi({ platformUrl: "https://www.humanthread.cn", poolToken: "htwp_bootstrap_value", fetch });
    const session = { poolId: "a".repeat(32), sessionToken: "htwps_session" };
    const event = (sequence: number) => ({
      agentRunId: "agent_run_1", loopRunId: "loop_run_1", loopNodeRunId: "node_run_1", loopNodeAttemptId: "attempt_1",
      attemptNo: 1, leaseGeneration: 2, sequence, eventType: "worker.stage.completed", occurredAt: "2026-08-24T08:00:00.000Z", payloadSummary: {},
    });

    await api.reportEvent(session, event(4));
    await api.reportEvent(session, event(5));

    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)))).toMatchObject([
      { events: [{ sequence: 4 }] },
      { events: [{ sequence: 5 }] },
    ]);
  });
});

describe("Linux Worker platform API request deadlines", () => {
  it("aborts a platform request that never responds so the tick loop cannot wedge", async () => {
    // A hung TCP connection previously blocked the worker's tick loop forever:
    // there was no timeout anywhere, so the process stayed alive but stopped
    // heartbeating and never claimed again. Every platform request must carry an
    // abort signal so a stalled request surfaces as a retryable failure.
    const seenSignals: Array<AbortSignal | undefined> = [];
    const fetch = vi.fn((_url: string, init?: RequestInit) => {
      const signal = init?.signal ?? undefined;
      seenSignals.push(signal);
      // Mirrors a black-holed connection: the response never arrives, and only
      // the abort signal settles the promise (exactly what undici does).
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
        });
      });
    });
    const api = createWorkerPlatformApi({
      platformUrl: "https://www.humanthread.cn",
      poolToken: "htwp_bootstrap_value",
      fetch: fetch as unknown as typeof globalThis.fetch,
      requestTimeoutMs: 50,
    });

    await expect(api.register({ instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, processEpoch: PROCESS_EPOCH }))
      .rejects.toMatchObject({ code: "provider_transport_timeout" });
    expect(seenSignals[0]).toBeInstanceOf(AbortSignal);
  });

  it("keeps the default timeout generous enough for a slow platform", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({
      poolId: "a".repeat(32), sessionId: "b".repeat(32), sessionToken: "htwps_session", expiresAt: "2026-08-24T08:15:00.000Z",
    }));
    const api = createWorkerPlatformApi({
      platformUrl: "https://www.humanthread.cn",
      poolToken: "htwp_bootstrap_value",
      fetch,
    });

    await expect(api.register({ instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, processEpoch: PROCESS_EPOCH })).resolves.toBeTruthy();
  });
});

describe("Linux Worker platform API session liveness", () => {
  it("reports a session gone when the platform returns 404", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        poolId: "a".repeat(32), sessionId: "b".repeat(32), sessionToken: "htwps_session", expiresAt: "2026-08-24T08:15:00.000Z",
      }))
      .mockResolvedValueOnce(Response.json({ ok: false, errorCode: "live_session_not_found" }, { status: 404 }));
    const api = createWorkerPlatformApi({ platformUrl: "https://www.humanthread.cn", poolToken: "htwp_bootstrap_value", fetch });
    const session = await api.register({ instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, processEpoch: PROCESS_EPOCH });

    await expect(api.isSessionActive!(session, "d".repeat(32))).resolves.toBe(false);
  });

  it("reports a session active while the platform still returns it", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        poolId: "a".repeat(32), sessionId: "b".repeat(32), sessionToken: "htwps_session", expiresAt: "2026-08-24T08:15:00.000Z",
      }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: { active: true } }));
    const api = createWorkerPlatformApi({ platformUrl: "https://www.humanthread.cn", poolToken: "htwp_bootstrap_value", fetch });
    const session = await api.register({ instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, processEpoch: PROCESS_EPOCH });

    await expect(api.isSessionActive!(session, "d".repeat(32))).resolves.toBe(true);
  });

  it("mints a fresh execution ticket for a reconnect", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        poolId: "a".repeat(32), sessionId: "b".repeat(32), sessionToken: "htwps_session", expiresAt: "2026-08-24T08:15:00.000Z",
      }))
      .mockResolvedValueOnce(Response.json({
        ok: true,
        result: {
          relayUrl: "wss://www.humanthread.cn/live-session/execution?sessionId=" + "d".repeat(32) + "&ticket=fresh",
          authorization: "fresh",
          expiresAt: "2026-10-14T11:00:00.000Z",
        },
      }));
    const api = createWorkerPlatformApi({ platformUrl: "https://www.humanthread.cn", poolToken: "htwp_bootstrap_value", fetch });
    const session = await api.register({ instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, processEpoch: PROCESS_EPOCH });

    await expect(api.liveSessionExecutionTicket!(session, "d".repeat(32))).resolves.toEqual({
      relayUrl: "wss://www.humanthread.cn/live-session/execution?sessionId=" + "d".repeat(32) + "&ticket=fresh",
      authorization: "fresh",
      expiresAt: "2026-10-14T11:00:00.000Z",
    });
    expect(String(fetch.mock.calls[1]?.[0])).toContain("/api/worker-pools/live-sessions/" + "d".repeat(32) + "/execution-ticket");
  });

  it("rejects an execution ticket response that is missing the relay url", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        poolId: "a".repeat(32), sessionId: "b".repeat(32), sessionToken: "htwps_session", expiresAt: "2026-08-24T08:15:00.000Z",
      }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: { authorization: "fresh", expiresAt: "2026-10-14T11:00:00.000Z" } }));
    const api = createWorkerPlatformApi({ platformUrl: "https://www.humanthread.cn", poolToken: "htwp_bootstrap_value", fetch });
    const session = await api.register({ instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, processEpoch: PROCESS_EPOCH });

    await expect(api.liveSessionExecutionTicket!(session, "d".repeat(32))).rejects.toMatchObject({ code: "provider_protocol_error" });
  });

  it("treats a transport failure as still-active rather than ending a live session", async () => {
    // A transient network error is not evidence the session ended; returning
    // false here would tear down a healthy TUI.
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        poolId: "a".repeat(32), sessionId: "b".repeat(32), sessionToken: "htwps_session", expiresAt: "2026-08-24T08:15:00.000Z",
      }))
      .mockRejectedValueOnce(new Error("network down"));
    const api = createWorkerPlatformApi({ platformUrl: "https://www.humanthread.cn", poolToken: "htwp_bootstrap_value", fetch });
    const session = await api.register({ instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, processEpoch: PROCESS_EPOCH });

    await expect(api.isSessionActive!(session, "d".repeat(32))).resolves.toBe(true);
  });
  it("reuses one result command id when delivery is retried", async () => {
    let rejectFirst: ((error: Error) => void) | undefined;
    const fetch = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((_resolve, reject) => { rejectFirst = reject; }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: { completed: true } }));
    const api = createWorkerPlatformApi({ platformUrl: "https://www.humanthread.cn", poolToken: "htwp_bootstrap_value", fetch });
    const session = { poolId: "a".repeat(32), sessionToken: "htwps_session" };
    const result = {
      agentRunId: "agent_run_1", loopRunId: "loop_run_1", loopNodeRunId: "node_run_1",
      loopNodeAttemptId: "attempt_1", attemptNo: 1, leaseGeneration: 2,
      result: { outcome: "success" as const, output: {}, artifactRefs: [], effectReceipts: [] },
    };

    const first = api.reportResult(session, result);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    rejectFirst?.(Object.assign(new Error("network reset"), { code: "provider_transport_error" }));
    await expect(first).rejects.toMatchObject({ code: "provider_transport_error" });
    await api.reportResult(session, result);

    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)));
    expect(bodies[0].commandId).toBe(bodies[1].commandId);
  });

  it("parses a frozen plugin assignment without model credentials and keeps its exact download facts", () => {
    const parsed = parseWorkerExecutionSnapshot({
      version: 1,
      workerPoolId: "a".repeat(32),
      resourcePolicyVersion: `sha256:${"9".repeat(64)}`,
      repository: {
        url: "https://gitlab.example.com/humanthread.git",
        branch: "main",
        branchPolicy: { allowedBranches: ["main"] },
      },
      plugin: {
        installationId: "b".repeat(32),
        installationVersionId: "c".repeat(32),
        packageVersionId: "d".repeat(32),
        packageId: "io.humanthread.examples.video-trim",
        version: "0.1.0",
        digest: `sha256:${"e".repeat(64)}`,
        publisherId: "humanthread",
        nodeType: "io.humanthread.examples.video.trim@1",
        entry: "dist/index.js",
        permissions: ["media.read"],
        credentialScopes: [],
        projectGrantId: "f".repeat(32),
        networkPolicy: "none",
        package: {
          objectKey: `plugin-packages/${"2".repeat(32)}.htplugin`,
          sizeBytes: 4096,
          archiveSha256: "1".repeat(64),
          provider: "s3",
          scanStatus: "pending_scan",
          expiresAt: "2026-10-27T02:00:00.000Z",
        },
      },
      resources: { gpu: false, unityBuild: false },
      deliveryPolicy: { requireGitDelivery: false },
      grants: [],
      logPolicy: { redactCredentials: true },
    });

    expect(parsed?.plugin).toMatchObject({
      digest: `sha256:${"e".repeat(64)}`,
      nodeType: "io.humanthread.examples.video.trim@1",
      package: { sizeBytes: 4096 },
    });
    expect(parsed).not.toHaveProperty("model");
    expect(JSON.stringify(parsed)).not.toContain("apiKey");
  });

  it("keeps the policy-provisioned remote connector endpoint through snapshot parsing", () => {
    const base = {
      version: 1,
      workerPoolId: "a".repeat(32),
      resourcePolicyVersion: `sha256:${"9".repeat(64)}`,
      repository: { url: "https://gitlab.example.com/humanthread.git", branch: "main", branchPolicy: { allowedBranches: ["main"] } },
      resources: { gpu: false, unityBuild: false },
      deliveryPolicy: { requireGitDelivery: false },
      grants: [],
      logPolicy: { redactCredentials: true },
    };
    const plugin = {
      installationId: "b".repeat(32),
      installationVersionId: "c".repeat(32),
      packageVersionId: "d".repeat(32),
      packageId: "io.example.remote",
      version: "0.1.0",
      digest: `sha256:${"e".repeat(64)}`,
      publisherId: "acme",
      nodeType: "io.example.remote.call@1",
      entry: "dist/index.js",
      permissions: ["network.allowlisted"],
      credentialScopes: [],
      projectGrantId: "f".repeat(32),
      networkPolicy: "internet",
      package: {
        objectKey: `plugin-packages/${"2".repeat(32)}.htplugin`,
        sizeBytes: 2048,
        archiveSha256: "1".repeat(64),
        provider: "s3",
        scanStatus: "pending_scan",
        expiresAt: "2026-10-27T02:00:00.000Z",
      },
    };

    // 有策略端点时必须原样保留，否则执行期会报 endpoint_not_provisioned。
    const withEndpoint = parseWorkerExecutionSnapshot({
      ...base,
      plugin: { ...plugin, provisionedBaseUrl: "https://api.example.com/hook" },
    });
    expect(withEndpoint?.plugin?.provisionedBaseUrl).toBe("https://api.example.com/hook");

    // 没有策略端点时必须保持缺失，不能凭空生成。
    const withoutEndpoint = parseWorkerExecutionSnapshot({ ...base, plugin });
    expect(withoutEndpoint?.plugin?.provisionedBaseUrl).toBeUndefined();
  });

});
