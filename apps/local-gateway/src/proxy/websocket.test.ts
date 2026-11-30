import { describe, expect, it, vi } from "vitest";

import {
  PROXY_WS_MAX_FRAME_BYTES,
  PROXY_WS_MAX_OUTPUT_QUEUE_BYTES,
  PROXY_WS_MAX_PAGE_CALLBACK_BYTES,
  GatewayWebSocketBridge,
  type ProxyWebSocketPeer,
  type ProxyWebSocketUpstream,
} from "./websocket";

function peer(bufferedAmount = 0) {
  return {
    bufferedAmount,
    send: vi.fn<(text: string) => void>(),
    close: vi.fn<(code: number, reason: string) => void>(),
  } satisfies ProxyWebSocketPeer;
}

function upstream() {
  return { send: vi.fn<(text: string) => void>() } satisfies ProxyWebSocketUpstream;
}

function outputFrame(sequence: number, bytes: number) {
  return JSON.stringify({
    type: "server.output",
    sequence,
    data: Buffer.alloc(bytes, 1).toString("base64"),
  });
}

function parse(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>;
}

describe("gateway proxy websocket bridge", () => {
  it("publishes the relay-compatible backpressure and callback limits", () => {
    expect(PROXY_WS_MAX_OUTPUT_QUEUE_BYTES).toBe(4 * 1024 * 1024);
    expect(PROXY_WS_MAX_PAGE_CALLBACK_BYTES).toBe(512 * 1024);
    expect(PROXY_WS_MAX_FRAME_BYTES).toBe(256 * 1024);
  });

  it("forwards bounded client input and rejects oversized or ticket-bearing frames", () => {
    const client = peer();
    const target = upstream();
    const bridge = new GatewayWebSocketBridge({ client, upstream: target });

    bridge.receiveFromClient(JSON.stringify({
      type: "control.input",
      data: Buffer.from("ls\n").toString("base64"),
    }));
    expect(target.send).toHaveBeenCalledTimes(1);
    expect(parse(target.send.mock.calls[0]![0])).toMatchObject({ type: "control.input" });

    const oversized = JSON.stringify({
      type: "control.input",
      data: Buffer.alloc(PROXY_WS_MAX_FRAME_BYTES + 1, 1).toString("base64"),
    });
    bridge.receiveFromClient(oversized);
    expect(target.send).toHaveBeenCalledTimes(1);
    expect(parse(client.send.mock.calls.at(-1)![0])).toMatchObject({
      type: "server.error",
      code: "proxy_frame_too_large",
    });

    for (const frame of [
      { type: "control.input", data: "", ticket: "htlt.secret" },
      { type: "control.input", data: "", headers: { authorization: "Bearer x" } },
      { type: "control.input", data: "", grant: "htlt.secret" },
    ]) {
      bridge.receiveFromClient(JSON.stringify(frame));
    }
    expect(target.send).toHaveBeenCalledTimes(1);
    expect(parse(client.send.mock.calls.at(-1)![0])).toMatchObject({
      type: "server.error",
      code: "proxy_ticket_in_frame",
    });

    expect(bridge.state()).toMatchObject({ closed: false, cursor: 0 });
  });

  it("closes the client on output backpressure instead of growing memory", () => {
    const client = peer();
    const target = upstream();
    const bridge = new GatewayWebSocketBridge({ client, upstream: target });
    client.bufferedAmount = PROXY_WS_MAX_OUTPUT_QUEUE_BYTES - 100;

    bridge.receiveFromUpstream(outputFrame(1, 200));

    expect(client.close).toHaveBeenCalledWith(1013, "proxy_backpressure");
    expect(client.send).not.toHaveBeenCalled();
    expect(bridge.state().closed).toBe(true);
  });

  it("keeps a bounded replay window and answers a cursor outside it explicitly", () => {
    const client = peer();
    const bridge = new GatewayWebSocketBridge({ client, upstream: upstream() });
    for (let sequence = 1; sequence <= 4; sequence += 1) {
      bridge.receiveFromUpstream(outputFrame(sequence, 1024));
    }

    expect(bridge.state()).toMatchObject({ cursor: 4, replayBytes: 4 * 1024 });
    const sentBeforeReplay = client.send.mock.calls.length;
    bridge.replayFrom(1);
    expect(client.send).toHaveBeenCalledTimes(sentBeforeReplay + 3);
    expect(parse(client.send.mock.calls.at(-1)![0])).toMatchObject({ type: "server.output", sequence: 4 });

    for (let sequence = 5; sequence <= 9; sequence += 1) {
      bridge.receiveFromUpstream(outputFrame(sequence, 1024 * 1024));
    }
    const before = client.send.mock.calls.length;
    bridge.replayFrom(1);
    expect(parse(client.send.mock.calls[before]![0])).toMatchObject({
      type: "server.replay",
      status: "unavailable",
    });
  });

  it("bounds page callbacks and forwards accepted callbacks upstream", () => {
    const client = peer();
    const target = upstream();
    const bridge = new GatewayWebSocketBridge({ client, upstream: target });

    bridge.receiveFromClient(JSON.stringify({
      type: "tui.page.callback",
      callbackId: "callback-1",
      payload: { ok: true },
    }));
    expect(target.send).toHaveBeenCalledTimes(1);
    expect(parse(target.send.mock.calls[0]![0])).toMatchObject({ type: "tui.page.callback" });

    bridge.receiveFromClient(JSON.stringify({
      type: "tui.page.callback",
      callbackId: "callback-2",
      payload: { text: "x".repeat(PROXY_WS_MAX_PAGE_CALLBACK_BYTES + 1) },
    }));
    expect(target.send).toHaveBeenCalledTimes(1);
    expect(parse(client.send.mock.calls.at(-1)![0])).toMatchObject({
      type: "server.error",
      code: "proxy_callback_too_large",
    });
  });

  it("rebuilds the upstream after a leader switch without restarting the task or dropping replay", () => {
    const client = peer();
    const first = upstream();
    const bridge = new GatewayWebSocketBridge({ client, upstream: first });
    bridge.receiveFromUpstream(outputFrame(1, 512));
    bridge.receiveFromUpstream(outputFrame(2, 512));

    const second = upstream();
    bridge.attachUpstream(second);
    expect(bridge.state()).toMatchObject({ cursor: 2, reconnects: 1, closed: false });
    expect(client.close).not.toHaveBeenCalled();

    bridge.replayFrom(0);
    expect(parse(client.send.mock.calls.at(-1)![0])).toMatchObject({ type: "server.output", sequence: 2 });

    bridge.receiveFromUpstream(outputFrame(3, 512));
    expect(parse(client.send.mock.calls.at(-1)![0])).toMatchObject({ type: "server.output", sequence: 3 });
    expect(first.send).not.toHaveBeenCalled();
    expect(client.close).not.toHaveBeenCalled();
  });
});
