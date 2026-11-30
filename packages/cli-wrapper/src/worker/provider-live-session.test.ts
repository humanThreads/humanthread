import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LiveSessionJournal } from "@humanthread/live-session-journal";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createDirectProviderLiveSession, createProviderLiveSession } from "./provider-live-session";
import type {
  WorkerHarnessSession,
  WorkerNormalizedRunEvent,
  WorkerProviderSessionHarness,
} from "./provider-harness";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function connector() {
  return {
    start: vi.fn(async () => undefined),
    heartbeat: vi.fn(async () => undefined),
    publish: vi.fn(async () => undefined),
    publishPhase: vi.fn(async () => undefined),
    attachInputHandlers: vi.fn(),
    attachReplayHandler: vi.fn(),
    attachPageProxyHandler: vi.fn(),
    attachPageCallbackHandler: vi.fn(),
    attachPageRegisterHandler: vi.fn(),
    publishReplayChunk: vi.fn(),
    publishReplayState: vi.fn(),
    publishPageCallback: vi.fn(),
    publishPageCallbackAck: vi.fn(),
    close: vi.fn(async () => undefined),
    state: () => "online" as const,
  };
}

function providerHarness(session: WorkerHarnessSession) {
  return {
    start: vi.fn(async () => undefined),
    runTurn: vi.fn(),
    openSession: vi.fn(async () => session),
    stop: vi.fn(async () => undefined),
  } satisfies WorkerProviderSessionHarness;
}

describe("provider LiveSession host", () => {
  it("sends a UTF-8 line from Relay input as one prompt", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-provider-live-"));
    roots.push(root);
    const send = vi.fn(async () => undefined);
    const session: WorkerHarnessSession = {
      providerSessionId: "deepseek_session_1",
      send,
      events: async function* () {},
      cancel: vi.fn(async () => undefined),
    };
    const live = createProviderLiveSession({
      provider: "deepseek",
      sessionId: "a".repeat(32),
      prompt: "initial prompt",
      cwd: join(root, "workspace"),
      harness: providerHarness(session),
      journal: new LiveSessionJournal({ rootDirectory: join(root, "journal") }),
      connector: connector(),
    });

    await live.handleInput(Buffer.from("检查 UTF-8 输出\n"));

    expect(send).toHaveBeenCalledWith("检查 UTF-8 输出");
  });

  it("journals and relays provider output before completing", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-provider-live-"));
    roots.push(root);
    const relay = connector();
    const journal = new LiveSessionJournal({ rootDirectory: join(root, "journal") });
    const session: WorkerHarnessSession = {
      providerSessionId: "claude_session_1",
      send: vi.fn(async () => undefined),
      events: async function* () {
        yield { type: "run.started" as const, providerSessionId: "claude_session_1", providerTransport: "claude_sdk" as const };
        yield { type: "agent.message.completed" as const, text: "provider output" };
        yield { type: "run.completed" as const, result: {} };
      },
      cancel: vi.fn(async () => undefined),
    };
    const live = createProviderLiveSession({
      provider: "claude",
      sessionId: "b".repeat(32),
      prompt: "initial prompt",
      cwd: join(root, "workspace"),
      harness: providerHarness(session),
      journal,
      connector: relay,
    });

    await live.run();

    const state = await journal.state("b".repeat(32));
    const chunks = await journal.read("b".repeat(32));
    expect(state.lastSequence).toBe(1);
    expect(Buffer.concat(chunks.chunks.map((chunk) => Buffer.from(chunk.bytes))).toString("utf8"))
      .toBe("provider output");
    expect(relay.publish).toHaveBeenCalledWith(Buffer.from("provider output"));
  });

  it("settles run after the first turn while the live session keeps streaming follow-up output", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-provider-live-"));
    roots.push(root);
    const relay = connector();
    const journal = new LiveSessionJournal({ rootDirectory: join(root, "journal") });
    let publishEvent: ((event: WorkerNormalizedRunEvent) => void) | null = null;
    const session: WorkerHarnessSession = {
      providerSessionId: "deepseek_session_multi_turn",
      send: vi.fn(async (prompt: string) => {
        publishEvent?.({ type: "agent.message.completed", text: `reply: ${prompt}` });
        publishEvent?.({ type: "run.completed", result: { prompt } });
      }),
      events: async function* () {
        const events: WorkerNormalizedRunEvent[] = [];
        let wake: (() => void) | null = null;
        publishEvent = (event: WorkerNormalizedRunEvent) => {
          events.push(event);
          wake?.();
        };
        for (;;) {
          while (events.length > 0) yield events.shift()!;
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = null;
        }
      },
    };
    const live = createProviderLiveSession({
      provider: "deepseek",
      sessionId: "f".repeat(32),
      prompt: "initial prompt",
      cwd: join(root, "workspace"),
      harness: providerHarness(session),
      journal,
      connector: relay,
    });

    const running = live.run();
    const waiting = live.wait();
    let waitSettled = false;
    void waiting.finally(() => { waitSettled = true; });
    await vi.waitFor(() => expect(publishEvent).not.toBeNull());
    const emit = publishEvent as unknown as (event: WorkerNormalizedRunEvent) => void;
    emit({
      type: "run.started",
      providerSessionId: "deepseek_session_multi_turn",
      providerTransport: "deepseek_acp",
    });
    emit({ type: "agent.message.completed", text: "initial reply" });
    emit({ type: "run.completed", result: { initial: true } });
    await vi.waitFor(() => expect(relay.publish).toHaveBeenCalledWith(Buffer.from("initial reply")));
    await expect(Promise.race([
      running.then(() => "settled" as const),
      new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 100)),
    ])).resolves.toBe("settled");

    await live.handleInput(Buffer.from("follow-up prompt\n"));
    await vi.waitFor(() => {
      expect(relay.publish).toHaveBeenCalledWith(Buffer.from("reply: follow-up prompt"));
    });
    expect(waitSettled).toBe(false);

    await live.close();
    await waiting;
    expect(session.send).toHaveBeenCalledWith("follow-up prompt");
  });

  it("rejects terminal resize explicitly for protocol-only providers", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-provider-live-"));
    roots.push(root);
    const live = createProviderLiveSession({
      provider: "deepseek",
      sessionId: "c".repeat(32),
      prompt: "initial prompt",
      cwd: join(root, "workspace"),
      harness: providerHarness({
        send: vi.fn(async () => undefined),
        events: async function* () {},
      }),
      journal: new LiveSessionJournal({ rootDirectory: join(root, "journal") }),
      connector: connector(),
    });

    await expect(live.resize({ rows: 24, cols: 80 })).rejects.toMatchObject({
      code: "provider_tui_unsupported",
    });
  });

  it("keeps a failed first turn from ending or rejecting the persistent session", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-provider-live-"));
    roots.push(root);
    let publishEvent: ((event: WorkerNormalizedRunEvent) => void) | null = null;
    const session: WorkerHarnessSession = {
      send: vi.fn(async (prompt: string) => {
        publishEvent?.({ type: "agent.message.completed", text: `recovered: ${prompt}` });
        publishEvent?.({ type: "run.completed", result: { recovered: true } });
      }),
      events: async function* () {
        const events: WorkerNormalizedRunEvent[] = [];
        let wake: (() => void) | null = null;
        publishEvent = (event: WorkerNormalizedRunEvent) => {
          events.push(event);
          wake?.();
        };
        for (;;) {
          while (events.length > 0) yield events.shift()!;
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = null;
        }
      },
      cancel: vi.fn(async () => undefined),
    };
    const live = createProviderLiveSession({
      provider: "claude",
      sessionId: "1".repeat(32),
      prompt: "initial prompt",
      cwd: join(root, "workspace"),
      harness: providerHarness(session),
      journal: new LiveSessionJournal({ rootDirectory: join(root, "journal") }),
      connector: connector(),
    });

    const running = live.run();
    const waiting = live.wait();
    await vi.waitFor(() => expect(publishEvent).not.toBeNull());
    const emit = publishEvent as unknown as (event: WorkerNormalizedRunEvent) => void;
    emit({ type: "run.failed", errorCode: "provider_rate_limited", message: "temporary" });

    await expect(running).resolves.toBeUndefined();
    await expect(live.result()).resolves.toMatchObject({ success: false });
    let waitSettled = false;
    void waiting.finally(() => { waitSettled = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(waitSettled).toBe(false);

    await live.handleInput(Buffer.from("try again\n"));
    await vi.waitFor(() => expect(session.send).toHaveBeenCalledWith("try again"));
    await live.close();
    await waiting;
  });

  it("cancels and stops the provider session on close", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-provider-live-"));
    roots.push(root);
    const cancel = vi.fn(async () => undefined);
    const harness = providerHarness({
      send: vi.fn(async () => undefined),
      events: async function* () {},
      cancel,
    });
    const live = createProviderLiveSession({
      provider: "claude",
      sessionId: "d".repeat(32),
      prompt: "initial prompt",
      cwd: join(root, "workspace"),
      harness,
      journal: new LiveSessionJournal({ rootDirectory: join(root, "journal") }),
      connector: connector(),
    });

    await live.run();
    await live.close();

    expect(cancel).toHaveBeenCalledOnce();
    expect(harness.stop).toHaveBeenCalledOnce();
  });

  it("hosts a taskless direct provider session with the same relay contract", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-provider-direct-"));
    roots.push(root);
    const relay = connector();
    const session: WorkerHarnessSession = {
      providerSessionId: "deepseek_direct",
      send: vi.fn(async () => undefined),
      events: async function* () {},
      cancel: vi.fn(async () => undefined),
    };
    const harness = providerHarness(session);
    const handle = await createDirectProviderLiveSession({
      provider: "deepseek",
      sessionId: "e".repeat(32),
      relayUrl: "wss://www.humanthread.cn/live-session/execution",
      workerPoolSessionToken: "pool-session-token",
      cwd: join(root, "workspace"),
      harness,
      journal: new LiveSessionJournal({ rootDirectory: join(root, "journal") }),
      connectorFactory: () => relay,
    });

    expect(relay.start).toHaveBeenCalledOnce();
    expect(relay.attachInputHandlers).toHaveBeenCalledOnce();
    expect(relay.attachReplayHandler).toHaveBeenCalledOnce();
    const handlers = relay.attachInputHandlers.mock.calls[0]![0] as { onInput(bytes: Uint8Array): Promise<void> };
    await handlers.onInput(Buffer.from("direct prompt\n"));
    expect(session.send).toHaveBeenCalledWith("direct prompt");
    await handle.close();
    expect(session.cancel).toHaveBeenCalledOnce();
  });
});
