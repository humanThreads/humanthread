import { describe, expect, it, vi } from "vitest";

import {
  LiveRelayRouter,
  MAX_OUTPUT_QUEUE_BYTES,
  parseProxyRequestFrame,
  parseRelayPhaseFrame,
} from "./router";

function attached(router: LiveRelayRouter, sessionId = "a".repeat(32)) {
  const sent: number[] = [];
  const disconnected = vi.fn();
  const viewer = router.attachViewer({
    sessionId,
    connectionId: "connection_1",
    lastSequence: 0,
    send: ({ sequence }) => sent.push(sequence),
    disconnect: disconnected,
  });
  return { viewer, sent, disconnected };
}

describe("LiveRelayRouter", () => {
  it("accepts only relative page proxy requests", () => {
    const frame = {
      requestId: "request_1",
      interactionId: "interaction_1",
      method: "GET" as const,
      path: "/pages/index.html",
      headers: { accept: "text/html" },
    };

    expect(parseProxyRequestFrame(frame)).toEqual(frame);
    expect(() => parseProxyRequestFrame({ ...frame, path: "https://evil.example/" }))
      .toThrow(expect.objectContaining({ code: "live_session_invalid" }));
    expect(() => parseProxyRequestFrame({ ...frame, path: "/pages/../secret.html" }))
      .toThrow(expect.objectContaining({ code: "live_session_invalid" }));
    expect(() => parseProxyRequestFrame({ ...frame, method: "POST" }))
      .toThrow(expect.objectContaining({ code: "live_session_invalid" }));
    expect(() => parseProxyRequestFrame({ ...frame, extra: true }))
      .toThrow(expect.objectContaining({ code: "live_session_invalid" }));
  });

  it("carries the registered entry path to the execution side", () => {
    // The Worker only learns which file to serve from this frame; without it
    // the page bridge answers tui_page_not_found and the member sees nothing.
    const frame = {
      requestId: "request_entry",
      interactionId: "interaction_entry",
      method: "GET" as const,
      path: "/smoke/interaction.html",
      entryPath: "smoke/interaction.html",
      headers: { accept: "text/html" },
    };

    expect(parseProxyRequestFrame(frame)).toEqual(frame);
    expect(() => parseProxyRequestFrame({ ...frame, entryPath: "/etc/passwd" }))
      .toThrow(expect.objectContaining({ code: "live_session_invalid" }));
    expect(() => parseProxyRequestFrame({ ...frame, entryPath: "../escape.html" }))
      .toThrow(expect.objectContaining({ code: "live_session_invalid" }));
    expect(() => parseProxyRequestFrame({ ...frame, entryPath: "smoke/interaction.txt" }))
      .toThrow(expect.objectContaining({ code: "live_session_invalid" }));
  });

  it("rejects a proxy response that exceeds the page size limit", () => {
    const router = new LiveRelayRouter();
    const sessionId = "6".repeat(32);
    router.registerSession({ sessionId, firstSequence: 1, lastSequence: 0 });
    router.attachViewer({
      sessionId,
      connectionId: "viewer_proxy",
      lastSequence: 0,
      send: () => undefined,
      sendText: () => undefined,
      disconnect: () => undefined,
    });
    router.requestPageProxy({
      sessionId,
      connectionId: "viewer_proxy",
      requestId: "request_large",
      interactionId: "interaction_1",
      method: "GET",
      path: "/pages/index.html",
      headers: {},
    });

    expect(() => router.routePageProxyResponse(sessionId, {
      requestId: "request_large",
      status: 200,
      contentType: "text/html",
      bodyBase64: Buffer.alloc(512 * 1024 + 1).toString("base64"),
      checksum: "a".repeat(64),
    })).toThrow(expect.objectContaining({ code: "live_session_backpressure" }));
  });

  it("answers a pending page proxy request when the execution node disconnects", () => {
    const router = new LiveRelayRouter();
    const sessionId = "7".repeat(32);
    router.registerExecution({ sessionId, connectionId: "exec_1", firstSequence: 1, lastSequence: 0 });
    const viewerFrames: string[] = [];
    router.attachViewer({
      sessionId,
      connectionId: "viewer_offline",
      lastSequence: 0,
      send: () => undefined,
      sendText: (text) => viewerFrames.push(text),
      disconnect: () => undefined,
    });
    const proxied: unknown[] = [];
    router.attachPageProxySender(sessionId, (frame) => proxied.push(frame));
    router.requestPageProxy({
      sessionId,
      connectionId: "viewer_offline",
      requestId: "request_offline",
      interactionId: "interaction_1",
      method: "GET",
      path: "/pages/index.html",
      headers: {},
    });

    router.detachExecution(sessionId, "exec_1");

    // 挂起的代理请求再也不会有人回应：必须立刻给 viewer 一条稳定的离线
    // 响应，否则浏览器只能等到自己的 15 秒超时。
    const offline = viewerFrames
      .map((text) => JSON.parse(text) as Record<string, unknown>)
      .filter((frame) => frame.type === "server.pageProxyResponse");
    expect(offline).toHaveLength(1);
    expect(offline[0]).toMatchObject({
      requestId: "request_offline",
      errorCode: "proxy_target_offline",
      status: 503,
    });

    // 清理后再重连：新请求照常路由到新的 execution 连接。
    const replayed: unknown[] = [];
    router.registerExecution({ sessionId, connectionId: "exec_2", firstSequence: 1, lastSequence: 0 });
    router.attachPageProxySender(sessionId, (frame) => replayed.push(frame));
    expect(router.requestPageProxy({
      sessionId,
      connectionId: "viewer_offline",
      requestId: "request_after_reconnect",
      interactionId: "interaction_1",
      method: "GET",
      path: "/pages/index.html",
      headers: {},
    })).toBe(true);
    expect(replayed).toHaveLength(1);
    router.routePageProxyResponse(sessionId, {
      requestId: "request_after_reconnect",
      status: 200,
      contentType: "text/html",
      bodyBase64: Buffer.from("<p>ok</p>").toString("base64"),
      checksum: "c".repeat(64),
    });
    const resumed = viewerFrames
      .map((text) => JSON.parse(text) as Record<string, unknown>)
      .filter((frame) => frame.requestId === "request_after_reconnect");
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({ status: 200 });
  });

  it("answers a page proxy request immediately when no execution worker is attached", () => {
    const router = new LiveRelayRouter();
    const sessionId = "8".repeat(32);
    router.registerSession({ sessionId, firstSequence: 1, lastSequence: 0 });
    const viewerFrames: string[] = [];
    router.attachViewer({
      sessionId,
      connectionId: "viewer_before_worker",
      lastSequence: 0,
      send: () => undefined,
      sendText: (text) => viewerFrames.push(text),
      disconnect: () => undefined,
    });

    // Worker 尚未（或不再）连接：浏览器此时点链接不能悬挂到自己的 15 秒超时，
    // 必须立刻拿到可重试的离线错误码。
    expect(router.requestPageProxy({
      sessionId,
      connectionId: "viewer_before_worker",
      requestId: "request_no_exec",
      interactionId: "interaction_1",
      method: "GET",
      path: "/pages/index.html",
      headers: {},
    })).toBe(false);

    expect(viewerFrames.map((text) => JSON.parse(text) as Record<string, unknown>)).toEqual([
      expect.objectContaining({
        type: "server.pageProxyResponse",
        requestId: "request_no_exec",
        status: 503,
        errorCode: "proxy_target_offline",
      }),
    ]);
  });

  it("routes a page proxy response only to the requesting viewer", () => {
    const router = new LiveRelayRouter();
    const sessionId = "5".repeat(32);
    router.registerSession({ sessionId, firstSequence: 1, lastSequence: 0 });
    const first: string[] = [];
    const second: string[] = [];
    router.attachViewer({
      sessionId,
      connectionId: "viewer_first",
      lastSequence: 0,
      send: () => undefined,
      sendText: (text) => first.push(text),
      disconnect: () => undefined,
    });
    router.attachViewer({
      sessionId,
      connectionId: "viewer_second",
      lastSequence: 0,
      send: () => undefined,
      sendText: (text) => second.push(text),
      disconnect: () => undefined,
    });
    // 有一个真的 execution 侧在听，才谈得上「只回给发起请求的 viewer」。
    router.attachPageProxySender(sessionId, () => undefined);
    router.requestPageProxy({
      sessionId,
      connectionId: "viewer_first",
      requestId: "request_targeted",
      interactionId: "interaction_1",
      method: "GET",
      path: "/pages/index.html",
      headers: {},
    });

    router.routePageProxyResponse(sessionId, {
      requestId: "request_targeted",
      status: 200,
      contentType: "text/html",
      bodyBase64: Buffer.from("<p>ok</p>").toString("base64"),
      checksum: "b".repeat(64),
    });

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0);
    expect(JSON.parse(first[0]!)).toMatchObject({ type: "server.pageProxyResponse", status: 200 });
  });

  it("delivers a page callback only to the current execution connection", () => {
    const router = new LiveRelayRouter();
    const sessionId = "4".repeat(32);
    router.registerSession({ sessionId, firstSequence: 1, lastSequence: 0 });
    const delivered: string[] = [];
    router.attachPageCallbackSender(sessionId, (frame) => delivered.push(JSON.stringify(frame)));

    router.publishPageCallback(sessionId, {
      interactionId: "interaction_1",
      submissionId: "submission_1",
      answers: { decision: ["approve"] },
      body: "approved",
      occurredAt: "2026-10-08T00:00:00.000Z",
    });

    expect(delivered).toHaveLength(1);
    expect(JSON.parse(delivered[0]!)).toMatchObject({
      type: "tui.page.callback",
      submissionId: "submission_1",
    });
    router.attachPageCallbackSender(sessionId, null);
    router.publishPageCallback(sessionId, {
      interactionId: "interaction_1",
      submissionId: "submission_2",
      answers: {},
      body: "",
      occurredAt: "2026-10-08T00:00:01.000Z",
    });
    expect(delivered).toHaveLength(1);
  });

  it("accepts a bounded relay phase frame and rejects unknown keys", () => {
    const frame = {
      phase: "git.fetch",
      status: "running",
      startedAt: "2026-09-30T00:00:00.000Z",
      finishedAt: null,
      code: null,
      summary: "正在同步远端引用",
      attemptNo: 1,
      leaseGeneration: 2,
    };

    expect(parseRelayPhaseFrame(frame)).toEqual(frame);
    expect(() => parseRelayPhaseFrame({ ...frame, extra: true })).toThrow(
      expect.objectContaining({ code: "live_session_invalid" }),
    );
  });

  it("rejects ANSI escape sequences, control characters and secret-bearing phase summaries", () => {
    const frame = {
      phase: "git.fetch",
      status: "running",
      startedAt: "2026-09-30T00:00:00.000Z",
      finishedAt: null,
      code: null,
      summary: "ok",
      attemptNo: 1,
      leaseGeneration: 2,
    };

    expect(() => parseRelayPhaseFrame({ ...frame, summary: "\u001b[31mred\u001b[0m" })).toThrow(
      expect.objectContaining({ code: "live_session_invalid" }),
    );
    expect(() => parseRelayPhaseFrame({ ...frame, summary: "bad\u0000value" })).toThrow(
      expect.objectContaining({ code: "live_session_invalid" }),
    );
    expect(() => parseRelayPhaseFrame({ ...frame, summary: "token=ghp_1234567890abcdefghij" })).toThrow(
      expect.objectContaining({ code: "live_session_invalid" }),
    );
    expect(() => parseRelayPhaseFrame({ ...frame, summary: "fetch https://user:pw@example.com/repo.git?token=abc" }))
      .toThrow(expect.objectContaining({ code: "live_session_invalid" }));
  });

  it("rejects a phase frame whose encoded payload exceeds 16 KiB", () => {
    const frame = {
      phase: "git.fetch",
      status: "running",
      startedAt: "2026-09-30T00:00:00.000Z",
      finishedAt: null,
      code: null,
      summary: "x".repeat(512),
      attemptNo: 1,
      leaseGeneration: 2,
    };

    expect(parseRelayPhaseFrame(frame)).toBeTruthy();
    expect(() => parseRelayPhaseFrame({ ...frame, summary: "x".repeat(524_288) })).toThrow(
      expect.objectContaining({ code: "live_session_invalid" }),
    );
  });

  it("keeps the latest phase frame without assigning it an output sequence", () => {
    const router = new LiveRelayRouter();
    const sessionId = "9".repeat(32);
    router.registerSession({ sessionId, firstSequence: 1, lastSequence: 7 });

    router.publishPhase(sessionId, {
      phase: "git.fetch",
      status: "running",
      startedAt: "2026-09-30T00:00:00.000Z",
      finishedAt: null,
      code: null,
      summary: null,
      attemptNo: 1,
      leaseGeneration: 2,
    });

    expect(router.latestPhase(sessionId)).toMatchObject({ phase: "git.fetch", status: "running" });
    expect(router.session(sessionId)?.lastSequence).toBe(7);
  });

  it("rejects control claim, input and resize from a viewer-scoped connection", () => {
    const router = new LiveRelayRouter();
    const sessionId = "8".repeat(32);
    router.registerSession({ sessionId, firstSequence: 1, lastSequence: 0 });
    router.attachViewer({
      sessionId,
      connectionId: "viewer_1",
      lastSequence: 0,
      readOnly: true,
      send: () => undefined,
      disconnect: () => undefined,
    });

    expect(() => router.claimControl(sessionId, "viewer_1"))
      .toThrow(expect.objectContaining({ code: "live_session_control_conflict" }));
    expect(() => router.writeInput(sessionId, "viewer_1", new Uint8Array([1])))
      .toThrow(expect.objectContaining({ code: "live_session_control_conflict" }));
    expect(() => router.resizeTerminal(sessionId, "viewer_1", { rows: 24, cols: 80 }))
      .toThrow(expect.objectContaining({ code: "live_session_control_conflict" }));
    expect(router.session(sessionId)?.controllerConnectionId).toBeNull();
  });

  it("does not change the controller lease when a viewer detaches", () => {
    const router = new LiveRelayRouter();
    const sessionId = "7".repeat(32);
    router.registerSession({ sessionId, firstSequence: 1, lastSequence: 0 });
    router.attachViewer({
      sessionId,
      connectionId: "controller_1",
      lastSequence: 0,
      send: () => undefined,
      disconnect: () => undefined,
    });
    router.attachViewer({
      sessionId,
      connectionId: "viewer_1",
      lastSequence: 0,
      readOnly: true,
      send: () => undefined,
      disconnect: () => undefined,
    });
    router.claimControl(sessionId, "controller_1");

    router.detachViewer(sessionId, "viewer_1");

    expect(router.session(sessionId)?.controllerConnectionId).toBe("controller_1");
  });

  it("sends the latest phase to a viewer that attaches late", () => {
    const router = new LiveRelayRouter();
    const sessionId = "6".repeat(32);
    router.registerSession({ sessionId, firstSequence: 0, lastSequence: 0 });
    router.publishPhase(sessionId, {
      phase: "worktree.prepare",
      status: "running",
      startedAt: "2026-09-30T00:00:00.000Z",
      finishedAt: null,
      code: null,
      summary: null,
      attemptNo: 1,
      leaseGeneration: 2,
    });
    const frames: Array<Record<string, unknown>> = [];
    router.attachViewer({
      sessionId,
      connectionId: "viewer_late",
      lastSequence: 0,
      readOnly: true,
      send: ({ bytes }) => frames.push(JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>),
      disconnect: () => undefined,
    });

    expect(frames).toContainEqual(expect.objectContaining({ type: "server.phase", phase: "worktree.prepare" }));
  });

  it("publishes target state as a text control frame instead of terminal bytes", () => {
    const router = new LiveRelayRouter();
    const sessionId = "9".repeat(32);
    router.registerSession({ sessionId, firstSequence: 1, lastSequence: 0 });
    const binaryFrames: Array<{ sequence: number; bytes: Uint8Array }> = [];
    const textFrames: string[] = [];
    router.attachViewer({
      sessionId,
      connectionId: "viewer_state",
      lastSequence: 0,
      readOnly: true,
      send: (frame) => binaryFrames.push(frame),
      sendText: (text) => textFrames.push(text),
      disconnect: () => undefined,
    });

    router.publishState(sessionId, { targetOnline: true });

    // A browser writes binary frames to xterm. Sending this JSON as binary makes
    // it look like the execution target never came online, so the waiting
    // overlay stays up until a manual refresh.
    expect(binaryFrames).toEqual([]);
    expect(textFrames.map((text) => JSON.parse(text) as Record<string, unknown>)).toEqual([
      { type: "server.state", targetOnline: true },
    ]);
  });

  it("rejects input unless the same connection holds control", () => {
    const router = new LiveRelayRouter();
    router.registerSession({ sessionId: "a".repeat(32), firstSequence: 1, lastSequence: 0 });
    attached(router);

    try {
      router.writeInput("a".repeat(32), "connection_1", new Uint8Array([1]));
      throw new Error("Expected control conflict");
    } catch (error) {
      expect(error).toMatchObject({ code: "live_session_control_conflict" });
    }
    router.claimControl("a".repeat(32), "connection_1");
    expect(() => router.writeInput("a".repeat(32), "connection_1", new Uint8Array([1]))).not.toThrow();
  });

  it("forwards controller input to the connected execution side", () => {
    const router = new LiveRelayRouter();
    const received: Uint8Array[] = [];
    const sessionId = "d".repeat(32);
    router.registerSession({ sessionId, firstSequence: 1, lastSequence: 0 });
    router.attachInputSender(sessionId, (bytes) => received.push(bytes));
    attached(router, sessionId);
    router.claimControl(sessionId, "connection_1");

    router.writeInput(sessionId, "connection_1", new Uint8Array([7, 8]));

    expect(received.map((bytes) => [...bytes])).toEqual([[7, 8]]);
  });

  it("notifies the execution side when control is claimed and released", () => {
    const router = new LiveRelayRouter();
    const states: string[] = [];
    const sessionId = "e".repeat(32);
    router.registerSession({ sessionId, firstSequence: 1, lastSequence: 0 });
    router.attachControlSender(sessionId, (state) => states.push(state));
    attached(router, sessionId);

    router.claimControl(sessionId, "connection_1");
    router.releaseControl(sessionId, "connection_1");

    expect(states).toEqual(["claimed", "released"]);
  });

  it("forwards the controller's terminal size to the execution side", () => {
    const router = new LiveRelayRouter();
    const sizes: Array<{ rows: number; cols: number }> = [];
    const sessionId = "c".repeat(32);
    router.registerSession({ sessionId, firstSequence: 1, lastSequence: 0 });
    router.attachResizeSender(sessionId, (size) => sizes.push(size));
    attached(router, sessionId);
    router.claimControl(sessionId, "connection_1");

    // A viewer that never reports its geometry leaves the remote PTY at the
    // launch default, so the TUI paints into the wrong shape.
    router.resizeTerminal(sessionId, "connection_1", { rows: 24, cols: 80 });

    expect(sizes).toEqual([{ rows: 24, cols: 80 }]);
    expect(router.session(sessionId)?.lastSize).toEqual({ rows: 24, cols: 80 });
  });

  it("rejects a terminal size from a connection that does not hold control", () => {
    const router = new LiveRelayRouter();
    const sessionId = "b".repeat(32);
    router.registerSession({ sessionId, firstSequence: 1, lastSequence: 0 });
    router.attachResizeSender(sessionId, () => undefined);
    attached(router, sessionId);

    expect(() => router.resizeTerminal(sessionId, "connection_1", { rows: 24, cols: 80 }))
      .toThrow(expect.objectContaining({ code: "live_session_control_conflict" }));
  });

  it("rejects a discontinuous output sequence instead of inventing history", () => {
    const router = new LiveRelayRouter();
    router.registerSession({ sessionId: "b".repeat(32), firstSequence: 1, lastSequence: 2 });

    try {
      router.publishOutput("b".repeat(32), { sequence: 4, bytes: new Uint8Array([4]) });
      throw new Error("Expected replay failure");
    } catch (error) {
      expect(error).toMatchObject({ code: "replay_unavailable" });
    }
  });

  it("drops only the slow viewer and keeps the session alive", () => {
    const router = new LiveRelayRouter();
    router.registerSession({ sessionId: "c".repeat(32), firstSequence: 1, lastSequence: 0 });
    const { disconnected } = attached(router, "c".repeat(32));

    router.publishOutput("c".repeat(32), { sequence: 1, bytes: new Uint8Array(MAX_OUTPUT_QUEUE_BYTES + 1) });

    expect(disconnected).toHaveBeenCalledWith("backpressure");
    expect(router.session("c".repeat(32))?.viewers.size).toBe(0);
  });
});

describe("LiveRelayRouter bounded replay", () => {
  it("keeps the replay buffer across an execution reconnect", () => {
    const router = new LiveRelayRouter();
    const sessionId = "d".repeat(32);
    router.registerExecution({ sessionId, connectionId: "exec_1", firstSequence: 1, lastSequence: 0 });
    router.publishOutput(sessionId, { sequence: 1, bytes: Buffer.from("before ") });
    router.publishOutput(sessionId, { sequence: 2, bytes: Buffer.from("restart") });

    router.detachExecution(sessionId, "exec_1");
    router.registerExecution({ sessionId, connectionId: "exec_2", firstSequence: 1, lastSequence: 2 });

    const received: string[] = [];
    router.attachViewer({
      sessionId,
      connectionId: "after_restart",
      lastSequence: 0,
      send: ({ bytes }) => received.push(Buffer.from(bytes).toString()),
      disconnect: vi.fn(),
    });

    // Deleting the route on disconnect wiped the only copy of the terminal
    // history, so a Worker reconnect showed the browser a permanently blank
    // terminal even though the TUI was streaming.
    expect(received.join("")).toContain("before ");
    expect(received.join("")).toContain("restart");
  });

  it("replays buffered output to a viewer that attaches after output started", () => {
    const router = new LiveRelayRouter();
    const sessionId = "f".repeat(32);
    router.registerSession({ sessionId, firstSequence: 1, lastSequence: 0 });
    router.publishOutput(sessionId, { sequence: 1, bytes: Buffer.from("hello ") });
    router.publishOutput(sessionId, { sequence: 2, bytes: Buffer.from("terminal") });

    const received: Array<{ sequence: number; text: string }> = [];
    router.attachViewer({
      sessionId,
      connectionId: "late_viewer",
      lastSequence: 0,
      send: ({ sequence, bytes }) => received.push({ sequence, text: Buffer.from(bytes).toString() }),
      disconnect: vi.fn(),
    });

    // Without replay a freshly attached browser renders nothing and the
    // terminal appears permanently blank even though the target is online.
    expect(received).toEqual([
      { sequence: 1, text: "hello " },
      { sequence: 2, text: "terminal" },
    ]);
  });

  it("resumes from the viewer cursor instead of resending everything", () => {
    const router = new LiveRelayRouter();
    const sessionId = "a".repeat(32);
    router.registerSession({ sessionId, firstSequence: 1, lastSequence: 0 });
    router.publishOutput(sessionId, { sequence: 1, bytes: Buffer.from("one") });
    router.publishOutput(sessionId, { sequence: 2, bytes: Buffer.from("two") });

    const received: number[] = [];
    router.attachViewer({
      sessionId,
      connectionId: "resuming_viewer",
      lastSequence: 1,
      send: ({ sequence }) => received.push(sequence),
      disconnect: vi.fn(),
    });

    expect(received).toEqual([2]);
  });

  it("routes journal replay bytes only to the viewer that requested them", () => {
    const router = new LiveRelayRouter();
    const sessionId = "e".repeat(32);
    router.registerSession({ sessionId, firstSequence: 1, lastSequence: 10 });
    const replayRequests: Array<{ requestId: string; afterSequence: number }> = [];
    router.attachReplaySender(sessionId, (request) => replayRequests.push(request));

    const requested: string[] = [];
    const other: string[] = [];
    router.attachViewer({
      sessionId,
      connectionId: "asker",
      lastSequence: 4,
      send: ({ bytes }) => requested.push(Buffer.from(bytes).toString()),
      sendText: vi.fn(),
      disconnect: vi.fn(),
    });
    router.attachViewer({
      sessionId,
      connectionId: "other",
      lastSequence: 10,
      send: ({ bytes }) => other.push(Buffer.from(bytes).toString()),
      sendText: vi.fn(),
      disconnect: vi.fn(),
    });

    expect(router.requestReplay({ sessionId, connectionId: "asker", requestId: "req_1", afterSequence: 4 })).toBe(true);
    expect(replayRequests).toEqual([{ requestId: "req_1", afterSequence: 4 }]);
    router.routeReplayChunk(sessionId, { requestId: "req_1", sequence: 5, bytes: Buffer.from("history") });

    expect(requested).toContain("history");
    expect(other).toEqual([]);
  });

  it("refuses a replay request when no execution connection can serve it", () => {
    const router = new LiveRelayRouter();
    const sessionId = "f".repeat(32);
    router.registerSession({ sessionId, firstSequence: 1, lastSequence: 10 });
    router.attachViewer({
      sessionId,
      connectionId: "asker",
      lastSequence: 4,
      send: vi.fn(),
      sendText: vi.fn(),
      disconnect: vi.fn(),
    });

    // With no Worker attached there is no journal to read, so the relay must
    // report the gap instead of silently pretending the history exists.
    expect(router.requestReplay({ sessionId, connectionId: "asker", requestId: "req_1", afterSequence: 4 })).toBe(false);
  });

  it("drops the oldest replayed bytes instead of growing without bound", () => {
    const router = new LiveRelayRouter();
    const sessionId = "b".repeat(32);
    router.registerSession({ sessionId, firstSequence: 1, lastSequence: 0 });
    router.publishOutput(sessionId, { sequence: 1, bytes: Buffer.alloc(MAX_OUTPUT_QUEUE_BYTES) });
    router.publishOutput(sessionId, { sequence: 2, bytes: Buffer.from("tail") });

    const received: Array<{ sequence: number; length: number }> = [];
    router.attachViewer({
      sessionId,
      connectionId: "viewer",
      lastSequence: 0,
      send: ({ sequence, bytes }) => received.push({ sequence, length: bytes.byteLength }),
      disconnect: vi.fn(),
    });

    expect(received.at(-1)).toEqual({ sequence: 2, length: 4 });
    expect(received.reduce((sum, chunk) => sum + chunk.length, 0)).toBeLessThanOrEqual(MAX_OUTPUT_QUEUE_BYTES);
  });

  it("does not replay to a viewer that is already current", () => {
    const router = new LiveRelayRouter();
    const sessionId = "c".repeat(32);
    router.registerSession({ sessionId, firstSequence: 1, lastSequence: 0 });
    router.publishOutput(sessionId, { sequence: 1, bytes: Buffer.from("done") });

    const received: number[] = [];
    router.attachViewer({
      sessionId,
      connectionId: "current_viewer",
      lastSequence: 1,
      send: ({ sequence }) => received.push(sequence),
      disconnect: vi.fn(),
    });

    expect(received).toEqual([]);
  });
});
