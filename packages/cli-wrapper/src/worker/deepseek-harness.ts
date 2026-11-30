import Ajv2020 from "ajv/dist/2020.js";

import { HARNESS_VERSION_CONTRACTS, verifyHarnessVersion } from "@humanthread/shared";

import type {
  WorkerHarnessTurnInput,
  WorkerNormalizedRunEvent,
  WorkerHarnessSession,
  WorkerProviderSessionHarness,
} from "./provider-harness";

type JsonRpcFrame = {
  jsonrpc?: "2.0";
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};

export type DeepSeekChild = {
  stdout: AsyncIterable<string>;
  stderr: AsyncIterable<string>;
  write(chunk: string): void;
  wait(): Promise<{ code: number | null; signal: string | null }>;
  cancel(): void;
};

export type DeepSeekSpawn = (input: {
  cwd: string;
  executable: string;
  args: string[];
  environment: Record<string, string>;
  signal: AbortSignal;
}) => DeepSeekChild;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function textOfContent(value: unknown): string {
  const content = record(value);
  return content?.type === "text" && typeof content.text === "string" ? content.text : "";
}

function normalizeUpdate(update: Record<string, unknown>): WorkerNormalizedRunEvent | null {
  if (update.sessionUpdate === "agent_message_chunk") {
    const text = textOfContent(update.content);
    return text ? { type: "agent.message.completed", text } : null;
  }
  if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
    const tool = typeof update.name === "string"
      ? update.name
      : typeof update.title === "string"
        ? update.title
        : "tool";
    return {
      type: update.status === "completed" || update.status === "failed"
        ? "tool.completed"
        : update.status === "pending" ? "tool.requested" : "tool.started",
      tool,
      payload: update,
    };
  }
  return null;
}

const internalErrors = new WeakSet<Error>();
function harnessError(code: string, message: string): Error & { code: string } {
  const error = Object.assign(new Error(message), { code });
  internalErrors.add(error);
  return error;
}

const MAX_RESULT_LENGTH = 262_144;
const MAX_SCHEMA_LENGTH = 65_536;

function terminalForError(error: unknown): WorkerNormalizedRunEvent {
  const controlled = error instanceof Error && internalErrors.has(error);
  const code = controlled ? record(error)?.code : undefined;
  if (code === "provider_cancelled") return { type: "run.cancelled" };
  return {
    type: "run.failed",
    errorCode: typeof code === "string" ? code : "provider_error",
    message: controlled ? error.message : "DeepSeek prompt failed",
  };
}

function structuredPrompt(text: string, schema: unknown): {
  text: string;
  parse(text: string): unknown;
} {
  if (schema === undefined) return { text, parse: (value) => value.trim() ? value : null };
  let serialized: string;
  let check: (value: unknown) => boolean;
  try {
    const object = record(schema);
    if (!object) throw new Error("not a schema object");
    serialized = JSON.stringify(object);
    if (serialized.length > MAX_SCHEMA_LENGTH) throw new Error("schema too large");
    // Compile locally; unresolved references are rejected without loading remote schemas.
    check = new Ajv2020({ strict: true }).compile(JSON.parse(serialized));
  } catch {
    throw harnessError("provider_protocol_error", "DeepSeek structured output schema is invalid or too large");
  }
  return {
    text: `${text}\n\nReturn exactly one JSON object (no prose) conforming to this JSON Schema:\n${serialized}`,
    parse(value) {
      let parsed: unknown;
      try {
        const trimmed = value.trim();
        const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(trimmed);
        parsed = JSON.parse(fenced?.[1] ?? trimmed);
      } catch {
        throw harnessError("stage_result_invalid", "DeepSeek did not return one complete JSON object");
      }
      if (!record(parsed) || !check(parsed)) {
        throw harnessError("stage_result_invalid", "DeepSeek result does not match the requested output schema");
      }
      return parsed;
    },
  };
}

/**
 * DSH's ACP profile is newline-delimited JSON-RPC over stdio. This harness
 * keeps the protocol local and exposes the same events the Codex path already
 * feeds into the Worker runtime.
 */
export function createDeepSeekWorkerHarness(input: {
  cwd: string;
  executable?: string;
  environment: Record<string, string>;
  reportedVersion: string;
  checklistMcp?: { url: string; headers: Record<string, string> };
  spawn: DeepSeekSpawn;
  signal?: AbortSignal;
}): WorkerProviderSessionHarness {
  const verification = verifyHarnessVersion({
    provider: "deepseek",
    reportedVersion: input.reportedVersion,
  });
  if (!verification.ok) {
    throw harnessError(
      verification.code,
      `DeepSeek Harness version is not the verified one (${verification.code})`,
    );
  }
  const controller = new AbortController();
  if (input.signal?.aborted) controller.abort();
  else input.signal?.addEventListener("abort", () => controller.abort(), { once: true, signal: controller.signal });
  let child: DeepSeekChild | null = null;
  let transportError: Error | null = null;
  let consumer: Promise<void> | null = null;
  let buffer = "";
  let nextRequestId = 1;
  let sessionId: string | null = null;
  let activePromptRequestId: number | null = null;
  let activePrompt: Promise<void> | null = null;
  const pending = new Map<number, {
    resolve(value: unknown): void;
    reject(error: Error): void;
  }>();
  let activePromptUpdate: ((event: WorkerNormalizedRunEvent) => void) | null = null;
  const mcpServers = input.checklistMcp
    ? [{
        type: "http",
        name: "humanthread_checklist",
        url: input.checklistMcp.url,
        headers: Object.entries(input.checklistMcp.headers)
          .map(([name, value]) => ({ name, value }))
          .sort((left, right) => left.name.localeCompare(right.name)),
      }]
    : [];

  const failPending = (error: Error): void => {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };
  controller.signal.addEventListener("abort", () => {
    failPending(harnessError("provider_cancelled", "DeepSeek Harness was stopped"));
  }, { once: true });

  const dispatch = (line: string): void => {
    if (!line.trim() || transportError || controller.signal.aborted) return;
    let frame: JsonRpcFrame;
    try {
      const decoded = record(JSON.parse(line));
      if (!decoded) throw new Error("ACP frame is not an object");
      frame = decoded as JsonRpcFrame;
    } catch {
      transportError = harnessError("provider_protocol_error", "DeepSeek ACP emitted malformed JSON");
      failPending(transportError);
      return;
    }
    if (typeof frame.id === "number" && frame.method === undefined) {
      const request = pending.get(frame.id);
      if (!request) return;
      pending.delete(frame.id);
      if (frame.error) {
        request.reject(harnessError("provider_error", "DeepSeek ACP request failed"));
      } else request.resolve(frame.result);
      return;
    }
    const event = normalizeSessionUpdate(frame);
    if (event) activePromptUpdate?.(event);
  };
  const request = (method: string, params?: unknown): Promise<unknown> => {
    if (controller.signal.aborted) return Promise.reject(harnessError("provider_cancelled", "DeepSeek Harness was stopped"));
    if (transportError) return Promise.reject(transportError);
    if (!child) return Promise.reject(harnessError("provider_unavailable", "DeepSeek Harness is not started"));
    const id = nextRequestId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        child!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) })}\n`);
      } catch {
        pending.delete(id);
        reject(harnessError("provider_protocol_error", "DeepSeek ACP could not write the request"));
      }
    });
  };

  type SessionEventListener = (event: WorkerNormalizedRunEvent) => void;
  const sessionEventListeners = new Set<SessionEventListener>();

  function normalizeSessionUpdate(frame: JsonRpcFrame): WorkerNormalizedRunEvent | null {
    if (frame.method !== "session/update") return null;
    const params = record(frame.params);
    if (!sessionId || (params?.sessionId !== undefined && params.sessionId !== sessionId)) return null;
    const update = record(params?.update);
    return update ? normalizeUpdate(update) : null;
  }
  const start = async (): Promise<void> => {
    if (controller.signal.aborted) throw harnessError("provider_cancelled", "DeepSeek Harness was stopped");
    if (transportError) throw transportError;
    if (child) return;
    child = input.spawn({
      cwd: input.cwd,
      executable: input.executable ?? "dsh",
      args: ["--profile", HARNESS_VERSION_CONTRACTS.deepseek.profile ?? "acp"],
      environment: input.environment,
      signal: controller.signal,
    });
    consumer = (async () => {
      for await (const chunk of child!.stdout) {
        buffer += chunk;
        for (;;) {
          const newline = buffer.indexOf("\n");
          if (newline < 0) break;
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          dispatch(line);
        }
      }
      if (buffer.trim()) dispatch(buffer);
      transportError ??= harnessError("provider_protocol_error", "DeepSeek Harness exited");
      failPending(transportError);
    })().catch(() => {
      transportError ??= harnessError("provider_protocol_error", "DeepSeek Harness stream failed");
      failPending(transportError);
    });
    await request("initialize", { protocolVersion: 1 });
  };
  const stop = async (): Promise<void> => {
    controller.abort();
    const stoppingChild = child;
    const exited = stoppingChild?.wait();
    stoppingChild?.cancel();
    failPending(harnessError("provider_cancelled", "DeepSeek Harness was stopped"));
    await consumer?.catch(() => undefined);
    await exited;
    child = null;
  };
  function emitEvent(event: WorkerNormalizedRunEvent): void {
    for (const listener of sessionEventListeners) listener(event);
  }
  const prompt = async (
    promptText: string,
    requestedSessionId: string | undefined,
    emit: (event: WorkerNormalizedRunEvent) => void,
    outputSchema: unknown,
  ): Promise<void> => {
    if (controller.signal.aborted) throw harnessError("provider_cancelled", "DeepSeek Harness was stopped");
    if (transportError) throw transportError;
    const output = structuredPrompt(promptText, outputSchema);
    if (!child) throw harnessError("provider_unavailable", "DeepSeek Harness is not started");
    if (!sessionId) {
      const created = record(await request("session/new", {
        cwd: input.cwd,
        mcpServers,
      }));
      sessionId = typeof created?.sessionId === "string" ? created.sessionId : requestedSessionId ?? null;
      if (!sessionId) throw harnessError("provider_protocol_error", "DeepSeek ACP did not return a session id");
      emit({
        type: "run.started",
        providerSessionId: sessionId,
        providerTransport: "deepseek_acp",
      });
    }
    if (controller.signal.aborted) throw harnessError("provider_cancelled", "DeepSeek Harness was stopped");
    if (transportError) throw transportError;
    if (activePromptRequestId !== null) {
      throw harnessError("provider_protocol_error", "DeepSeek ACP already has an active prompt");
    }
    const completion = new Promise<WorkerNormalizedRunEvent>((resolve) => {
      const promptRequestId = nextRequestId++;
      let text = "";
      let tooLarge = false;
      const finish = (terminal: WorkerNormalizedRunEvent): void => {
        // Detach synchronously, before the stdout consumer can read another frame.
        activePromptRequestId = null;
        activePromptUpdate = null;
        resolve(terminal);
      };
      activePromptUpdate = (event) => {
        if (event.type === "agent.message.completed") {
          if (tooLarge || event.text.length > MAX_RESULT_LENGTH - text.length) {
            tooLarge = true;
            text = "";
            return;
          }
          text += event.text;
        }
        emit(event);
      };
      pending.set(promptRequestId, {
        resolve(value) {
          const result = record(value);
          const stopReason = result?.stopReason;
          if (stopReason === "cancelled") return finish({ type: "run.cancelled" });
          if (stopReason !== "end_turn") {
            const reason = stopReason === "max_tokens" || stopReason === "max_turn_requests" || stopReason === "refusal" ? stopReason : null;
            return finish({
              type: "run.failed", errorCode: "provider_error",
              message: reason ? `DeepSeek stopped with ${reason}` : "DeepSeek prompt failed",
            });
          }
          if (tooLarge) {
            return finish({ type: "run.failed", errorCode: "stage_result_invalid", message: "DeepSeek final output exceeded the result size limit" });
          }
          try {
            finish({ type: "run.completed", result: output.parse(text), ...(result?.usage === undefined ? {} : { usage: result.usage }) });
          } catch (error) {
            finish(terminalForError(error));
          }
        },
        reject(error) { finish(terminalForError(error)); },
      });
      activePromptRequestId = promptRequestId;
      try {
        child!.write(`${JSON.stringify({
          jsonrpc: "2.0",
          id: promptRequestId,
          method: "session/prompt",
          params: { sessionId, prompt: [{ type: "text", text: output.text }] },
        })}\n`);
      } catch (error) {
        pending.delete(promptRequestId);
        finish(terminalForError(error));
      }
    });
    emit(await completion);
  };

  const startPrompt = (promptText: string, requestedSessionId: string | undefined, outputSchema: unknown): Promise<void> => {
    const previous = activePrompt ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(async () => {
      try {
        await prompt(promptText, requestedSessionId, emitEvent, outputSchema);
      } catch (error) {
        emitEvent(terminalForError(error));
      }
    });
    activePrompt = current;
    return current;
  };

  const runPrompt = async function* (
    promptText: string,
    outputSchema: unknown,
  ): AsyncIterable<WorkerNormalizedRunEvent> {
    const queued: WorkerNormalizedRunEvent[] = [];
    let wake: (() => void) | null = null;
    let listening = true;
    const enqueue = (event: WorkerNormalizedRunEvent): void => {
      if (!listening) return;
      queued.push(event);
      wake?.();
    };
    void prompt(promptText, undefined, enqueue, outputSchema).catch((error: unknown) => enqueue(terminalForError(error)));
    try {
      for (;;) {
        const next = queued.shift();
        if (next) {
          yield next;
          if (next.type === "run.completed" || next.type === "run.failed" || next.type === "run.cancelled") return;
        } else {
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = null;
        }
      }
    } finally {
      listening = false;
      queued.length = 0;
      wake = null;
    }
  };
  const runTurn = async function* (turn: WorkerHarnessTurnInput): AsyncIterable<WorkerNormalizedRunEvent> {
    if (!child) throw harnessError("provider_unavailable", "DeepSeek Harness is not started");
    if (turn.resumeSessionId) {
      const resumed = record(await request("session/resume", {
        sessionId: turn.resumeSessionId,
        cwd: input.cwd,
        mcpServers,
      }));
      sessionId = typeof resumed?.sessionId === "string" ? resumed.sessionId : turn.resumeSessionId;
    } else {
      const created = record(await request("session/new", {
        cwd: input.cwd,
        mcpServers: [],
      }));
      sessionId = typeof created?.sessionId === "string" ? created.sessionId : turn.requestedSessionId ?? null;
    }
    if (!sessionId) throw harnessError("provider_protocol_error", "DeepSeek ACP did not return a session id");
    yield {
      type: "run.started",
      providerSessionId: sessionId,
      providerTransport: "deepseek_acp",
    };
    yield* runPrompt(turn.prompt, turn.structuredOutputSchema);
  };
  const openSession = async (sessionInput: {
    cwd: string;
    prompt: string;
    resumeSessionId?: string;
    requestedSessionId?: string;
    structuredOutputSchema?: unknown;
  }): Promise<WorkerHarnessSession> => {
    await start();
    if (sessionInput.resumeSessionId) {
      const resumed = record(await request("session/resume", {
        sessionId: sessionInput.resumeSessionId,
        cwd: sessionInput.cwd,
        mcpServers,
      }));
      sessionId = typeof resumed?.sessionId === "string" ? resumed.sessionId : sessionInput.resumeSessionId;
    }
    let initial = true;
    let eventsStarted = false;
    return {
      get providerSessionId() { return sessionId ?? undefined; },
      async send(promptText) {
        initial = false;
        void startPrompt(promptText, sessionInput.requestedSessionId, sessionInput.structuredOutputSchema);
      },
      events: async function* () {
        if (eventsStarted) {
          throw harnessError("provider_protocol_error", "DeepSeek session events can only be consumed once");
        }
        eventsStarted = true;
        const queue: WorkerNormalizedRunEvent[] = [];
        let wake: (() => void) | null = null;
        let stopped = false;
        const listener: SessionEventListener = (event) => {
          queue.push(event);
          wake?.();
        };
        const stop = (): void => {
          stopped = true;
          wake?.();
        };
        sessionEventListeners.add(listener);
        controller.signal.addEventListener("abort", stop, { once: true });
        try {
          if (initial) {
            initial = false;
            void startPrompt(sessionInput.prompt, sessionInput.requestedSessionId, sessionInput.structuredOutputSchema);
          }
          for (;;) {
            while (queue.length > 0) yield queue.shift()!;
            if (stopped || controller.signal.aborted) break;
            await new Promise<void>((resolve) => { wake = resolve; });
            wake = null;
          }
        } finally {
          controller.signal.removeEventListener("abort", stop);
          sessionEventListeners.delete(listener);
        }
      },
      async cancel() {
        if (sessionId && activePromptRequestId !== null) {
          await request("session/cancel", { sessionId }).catch(() => undefined);
        }
      },
      async close() {
        controller.abort();
      },
    };
  };
  return { start, runTurn, stop, openSession };
}
