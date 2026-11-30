import type { LiveSessionJournal } from "@humanthread/live-session-journal";
import type { AgentProvider } from "@humanthread/shared";

import type { WorkerLiveSessionConnector } from "./live-session-connector";
import { createWorkerLiveSessionConnector } from "./live-session-connector";
import type {
  WorkerHarnessSession,
  WorkerNormalizedRunEvent,
  WorkerProviderSessionHarness,
} from "./provider-harness";

export type ProviderLiveSession = {
  providerSessionId(): string | undefined;
  session(): Promise<WorkerHarnessSession>;
  run(): Promise<void>;
  result(): Promise<{ success: boolean; output: unknown }>;
  onEvent(listener: (event: WorkerNormalizedRunEvent) => void | Promise<void>): () => void;
  handleInput(bytes: Uint8Array): Promise<void>;
  resize(size: { rows: number; cols: number }): Promise<void>;
  close(): Promise<void>;
  wait(): Promise<void>;
};

function liveSessionError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function eventOutput(event: WorkerNormalizedRunEvent): string | null {
  if (event.type === "agent.message.completed") return event.text;
  if (event.type === "tool.requested" || event.type === "tool.started" || event.type === "tool.completed") {
    return `\n[${event.type}: ${event.tool}]\n`;
  }
  if (event.type === "approval.requested") return "\n[approval requested]\n";
  if (event.type === "run.failed") return `\n[run failed: ${event.errorCode}] ${event.message}\n`;
  if (event.type === "run.cancelled") return "\n[run cancelled]\n";
  return null;
}

/**
 * Maps one persistent provider session onto the existing Relay and journal
 * contract. Protocol-only providers do not own a PTY, so input is one completed
 * line per prompt and resize is explicitly unsupported.
 */
export function createProviderLiveSession(input: {
  provider: Exclude<AgentProvider, "codex">;
  sessionId: string;
  prompt: string;
  cwd: string;
  resumeSessionId?: string;
  requestedSessionId?: string;
  harness: WorkerProviderSessionHarness;
  journal: LiveSessionJournal;
  connector: WorkerLiveSessionConnector;
  onOutputError?: (error: unknown) => void;
}): ProviderLiveSession {
  let session: WorkerHarnessSession | null = null;
  let opening: Promise<WorkerHarnessSession> | null = null;
  let running: Promise<void> | null = null;
  let runningUntilClosed: Promise<void> | null = null;
  let closing: Promise<void> | null = null;
  let pendingText = "";
  let closeRequested = false;
  let wakeAfterClose: (() => void) | null = null;
  const eventListeners = new Set<(event: WorkerNormalizedRunEvent) => void | Promise<void>>();
  let assistantMessage = "";
  let terminal:
    | { type: "run.completed"; result: unknown }
    | { type: "run.failed"; errorCode: string; message: string }
    | { type: "run.cancelled" }
    | null = null;
  let turnCompletion: Promise<void> | null = null;
  let resolveTurnCompletion: (() => void) | null = null;
  let resolveResult: ((value: { success: boolean; output: unknown }) => void) | null = null;
  const resultPromise = new Promise<{ success: boolean; output: unknown }>((resolve) => {
    resolveResult = resolve;
  });

  const open = (): Promise<WorkerHarnessSession> => {
    opening ??= (async () => {
      await input.harness.start();
      const opened = await input.harness.openSession({
        cwd: input.cwd,
        prompt: input.prompt,
        ...(input.resumeSessionId ? { resumeSessionId: input.resumeSessionId } : {}),
        ...(input.requestedSessionId ? { requestedSessionId: input.requestedSessionId } : {}),
      });
      session = opened;
      return opened;
    })();
    return opening;
  };

  const publish = async (event: WorkerNormalizedRunEvent): Promise<void> => {
    const output = eventOutput(event);
    if (!output) return;
    const bytes = Buffer.from(output, "utf8");
    await input.journal.append(input.sessionId, bytes);
    try {
      await input.connector.publish(bytes);
    } catch (error) {
      input.onOutputError?.(error);
    }
  };

  const execute = async (): Promise<void> => {
    const opened = await open();
    const events = opened.events()[Symbol.asyncIterator]();
    for (;;) {
      if (closeRequested) break;
      const next = await Promise.race([
        events.next(),
        new Promise<IteratorResult<WorkerNormalizedRunEvent>>((resolve) => {
          wakeAfterClose = () => resolve({ done: true, value: undefined });
        }),
      ]).finally(() => {
        wakeAfterClose = null;
      });
      if (next.done) break;
      const event = next.value;
      for (const listener of eventListeners) {
        try {
          await listener(event);
        } catch (error) {
          input.onOutputError?.(error);
        }
      }
      await publish(event);
      if (event.type === "agent.message.completed") assistantMessage = event.text;
      if (event.type === "run.completed") {
        terminal = event;
        completedTurns += 1;
        resolveResult?.({ success: true, output: event.result ?? (assistantMessage.trim() || null) });
        resolveTurnCompletion?.();
        resolveTurnCompletion = null;
      }
      if (event.type === "run.failed") {
        terminal = event;
        completedTurns += 1;
        resolveResult?.({ success: false, output: event });
        resolveTurnCompletion?.();
        resolveTurnCompletion = null;
      }
      if (event.type === "run.cancelled") {
        terminal = event;
        completedTurns += 1;
        resolveResult?.({ success: false, output: event });
        resolveTurnCompletion?.();
        resolveTurnCompletion = null;
        break;
      }
    }
    if (!terminal) {
      resolveResult?.({ success: false, output: null });
      resolveTurnCompletion?.();
      resolveTurnCompletion = null;
    }
  };

  const run = (): Promise<void> => {
    runningUntilClosed ??= execute();
    const turnAtStart = completedTurns;
    turnCompletion ??= new Promise<void>((resolve) => { resolveTurnCompletion = resolve; });
    if (completedTurns > turnAtStart) return Promise.resolve();
    return turnCompletion;
  };

  const close = (): Promise<void> => {
    closing ??= (async () => {
      closeRequested = true;
      wakeAfterClose?.();
      const opened = session ?? await opening?.catch(() => null);
      await opened?.cancel?.().catch(() => undefined);
      await opened?.close?.().catch(() => undefined);
      await input.harness.stop().catch(() => undefined);
      await runningUntilClosed?.catch(() => undefined);
    })();
    return closing;
  };

  return {
    providerSessionId() {
      return session?.providerSessionId;
    },
    session: open,
    run,
    result: () => resultPromise,
    onEvent(listener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    async handleInput(bytes) {
      if (bytes.byteLength === 0 || bytes.byteLength > 256 * 1024) {
        throw liveSessionError("worker_backpressure", "Provider LiveSession input is invalid");
      }
      const text = Buffer.from(bytes).toString("utf8");
      pendingText += text;
      let newline = pendingText.indexOf("\n");
      while (newline >= 0) {
        const prompt = pendingText.slice(0, newline).replace(/\r$/u, "");
        pendingText = pendingText.slice(newline + 1);
        const opened = await open();
        if (prompt.trim()) {
          currentTurn += 1;
          if (currentTurn > 1 && completedTurns >= currentTurn - 1) {
            turnCompletion = new Promise<void>((resolve) => { resolveTurnCompletion = resolve; });
          }
          await opened.send(prompt);
        }
        newline = pendingText.indexOf("\n");
      }
    },
    async resize() {
      throw liveSessionError(
        "provider_tui_unsupported",
        `${input.provider} does not expose terminal resize for a LiveSession`,
      );
    },
    close,
    async wait() {
      await (runningUntilClosed ?? run());
    },
  };
}

export async function createDirectProviderLiveSession(input: {
  provider: Exclude<AgentProvider, "codex">;
  sessionId: string;
  relayUrl: string;
  workerPoolSessionToken: string;
  cwd: string;
  harness: WorkerProviderSessionHarness;
  journal: LiveSessionJournal;
  refreshRelayUrl?: () => Promise<{ relayUrl: string; authorization: string }>;
  connectorFactory?: (input: {
    relayUrl: string;
    sessionId: string;
    workerPoolSessionToken: string;
    onInput(bytes: Uint8Array): void | Promise<void>;
    onResize(size: { rows: number; cols: number }): void | Promise<void>;
  }) => WorkerLiveSessionConnector;
  onInputError?: (error: unknown) => void;
  onOutputError?: (error: unknown) => void;
}): Promise<{ close(): Promise<void>; wait(): Promise<void> }> {
  let live: ProviderLiveSession | null = null;
  const connector = input.connectorFactory
    ? input.connectorFactory({
        relayUrl: input.relayUrl,
        sessionId: input.sessionId,
        workerPoolSessionToken: input.workerPoolSessionToken,
        onInput: async (bytes) => {
          if (!live) throw liveSessionError("provider_tui_detached", "Provider LiveSession is not running");
          await live.handleInput(bytes);
        },
        onResize: async (size) => {
          if (!live) throw liveSessionError("provider_tui_detached", "Provider LiveSession is not running");
          await live.resize(size);
        },
      })
    : createWorkerLiveSessionConnector({
        relayUrl: input.relayUrl,
        sessionId: input.sessionId,
        workerPoolSessionToken: input.workerPoolSessionToken,
        heartbeatMs: 15_000,
        now: () => new Date(),
        ...(input.refreshRelayUrl ? { refreshRelayUrl: input.refreshRelayUrl } : {}),
        onInput: async (bytes) => {
          if (!live) throw liveSessionError("provider_tui_detached", "Provider LiveSession is not running");
          await live.handleInput(bytes);
        },
        onResize: async (size) => {
          if (!live) throw liveSessionError("provider_tui_detached", "Provider LiveSession is not running");
          await live.resize(size);
        },
        ...(input.onInputError ? { onInputError: input.onInputError } : {}),
      });
  live = createProviderLiveSession({
    provider: input.provider,
    sessionId: input.sessionId,
    prompt: "",
    cwd: input.cwd,
    harness: input.harness,
    journal: input.journal,
    connector,
    ...(input.onOutputError ? { onOutputError: input.onOutputError } : {}),
  });
  connector.attachInputHandlers({
    onInput: async (bytes) => live!.handleInput(bytes),
    onResize: async (size) => live!.resize(size),
  });
  connector.attachReplayHandler(async ({ requestId, afterSequence }) => {
    const replay = await input.journal.read(input.sessionId, afterSequence);
    if (replay.status === "replay_unavailable" || replay.chunks.length === 0) {
      connector.publishReplayState({
        requestId,
        status: replay.status === "replay_unavailable" ? "unavailable" : "ready",
        firstSequence: replay.firstSequence,
        lastSequence: replay.lastSequence,
      });
      return;
    }
    for (const chunk of replay.chunks) connector.publishReplayChunk(chunk);
    connector.publishReplayState({
      requestId,
      status: "ready",
      firstSequence: replay.firstSequence,
      lastSequence: replay.lastSequence,
    });
  });
  await connector.start();
  const running = live.run();
  return {
    async close() {
      await live?.close();
      await connector.close();
    },
    async wait() {
      await running.catch(() => undefined);
    },
  };
}
  let completedTurns = 0;
  let currentTurn = 0;
