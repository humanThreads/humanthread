import { HARNESS_VERSION_CONTRACTS } from "@humanthread/shared";

import type {
  WorkerHarnessTurnInput,
  WorkerNormalizedRunEvent,
  WorkerHarnessSession,
  WorkerProviderHarness,
  WorkerProviderSessionHarness,
} from "./provider-harness";

export type ClaudeMessage = Record<string, unknown>;

export type ClaudeQuery = (input: {
  prompt: string;
  options: Record<string, unknown>;
}) => AsyncIterable<ClaudeMessage>;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function normalize(message: ClaudeMessage): WorkerNormalizedRunEvent | null {
  if (message.type === "system" && message.subtype === "init") {
    return {
      type: "run.started",
      ...(typeof message.session_id === "string" ? { providerSessionId: message.session_id } : {}),
      providerTransport: "claude_sdk",
    };
  }
  if (message.type === "assistant") {
    const inner = record(message.message);
    const content = Array.isArray(inner?.content) ? inner.content : [];
    const text = content.flatMap((item) => {
      const block = record(item);
      return block?.type === "text" && typeof block.text === "string" ? [block.text] : [];
    }).join("");
    return text ? { type: "agent.message.completed", text } : null;
  }
  if (message.type === "permission_request") {
    return { type: "approval.requested", payload: { tool: message.tool_name, input: message.input } };
  }
  if (message.type === "result" && message.subtype === "success") {
    return {
      type: "run.completed",
      result: message.structured_output ?? message.result ?? {},
      ...(message.usage === undefined ? {} : { usage: message.usage }),
    };
  }
  if (message.type === "result") {
    return {
      type: "run.failed",
      errorCode: "provider_error",
      message: typeof message.result === "string" ? message.result.slice(0, 512) : "Claude run failed",
    };
  }
  return null;
}

export function createClaudeWorkerHarness(input: {
  cwd: string;
  model: string;
  environment: Record<string, string>;
  checklistMcp?: { url: string; headers: Record<string, string> };
  structuredOutputSchema?: unknown;
  query: ClaudeQuery;
  signal?: AbortSignal;
}): WorkerProviderSessionHarness {
  const controller = new AbortController();
  input.signal?.addEventListener("abort", () => controller.abort(), { once: true });
  let sessionId: string | undefined;
  const activeQueries = new Set<Promise<void>>();
  const query = async function* (request: Parameters<ClaudeQuery>[0]): AsyncIterable<ClaudeMessage> {
    if (controller.signal.aborted) return;
    let done!: () => void;
    const settled = new Promise<void>((resolve) => { done = resolve; });
    activeQueries.add(settled);
    try { yield* input.query(request); }
    finally { done(); activeQueries.delete(settled); }
  };
  return {
    async start() {
      // The SDK starts its bundled executable on the first query.
    },
    async *runTurn(turn: WorkerHarnessTurnInput) {
      const options: Record<string, unknown> = {
        cwd: input.cwd,
        model: input.model,
        abortController: controller,
        ...(turn.resumeSessionId ? { resume: turn.resumeSessionId } : {}),
        ...(input.checklistMcp ? {
          mcpServers: {
            humanthread_checklist: {
              type: "http",
              url: input.checklistMcp.url,
              headers: input.checklistMcp.headers,
            },
          },
        } : {}),
        ...(record(turn.structuredOutputSchema ?? input.structuredOutputSchema) ? {
          outputFormat: { type: "json_schema", schema: turn.structuredOutputSchema ?? input.structuredOutputSchema },
        } : {}),
      };
      try {
        for await (const message of query({ prompt: turn.prompt, options })) {
          if (typeof message.session_id === "string") sessionId = message.session_id;
          const event = normalize(message);
          if (event) yield event;
        }
      } catch (error) {
        yield controller.signal.aborted
          ? { type: "run.cancelled" }
          : {
              type: "run.failed",
              errorCode: "provider_error",
              message: error instanceof Error ? error.message.slice(0, 512) : "Claude query failed",
            };
      }
    },
    async stop() {
      controller.abort();
      await Promise.allSettled([...activeQueries]);
    },
    async openSession(sessionInput) {
      sessionId = sessionInput.resumeSessionId;
      type SessionEventListener = (event: WorkerNormalizedRunEvent) => void;
      const listeners = new Set<SessionEventListener>();
      const emit = (event: WorkerNormalizedRunEvent): void => {
        for (const listener of listeners) listener(event);
      };
      let queue = Promise.resolve();
      const execute = async (prompt: string): Promise<void> => {
        const options: Record<string, unknown> = {
          cwd: input.cwd,
          model: input.model,
          abortController: controller,
          ...(sessionId ? { resume: sessionId } : {}),
          ...(input.checklistMcp ? {
            mcpServers: {
              humanthread_checklist: {
                type: "http",
                url: input.checklistMcp.url,
                headers: input.checklistMcp.headers,
              },
            },
          } : {}),
          ...(record(sessionInput.structuredOutputSchema ?? input.structuredOutputSchema) ? {
            outputFormat: { type: "json_schema", schema: sessionInput.structuredOutputSchema ?? input.structuredOutputSchema },
          } : {}),
        };
        try {
          for await (const message of query({ prompt, options })) {
            if (typeof message.session_id === "string") sessionId = message.session_id;
            const event = normalize(message);
            if (event) emit(event);
          }
        } catch (error) {
          emit(controller.signal.aborted
            ? { type: "run.cancelled" }
            : {
                type: "run.failed",
                errorCode: "provider_error",
                message: error instanceof Error ? error.message.slice(0, 512) : "Claude query failed",
              });
        }
      };
      let first = true;
      let eventsStarted = false;
      return {
        get providerSessionId() { return sessionId; },
        async send(prompt) {
          queue = queue.catch(() => undefined).then(() => execute(prompt));
          void queue;
        },
        events: async function* () {
          if (eventsStarted) throw Object.assign(new Error("Claude session events can only be consumed once"), {
            code: "provider_protocol_error",
          });
          eventsStarted = true;
          const events: WorkerNormalizedRunEvent[] = [];
          let wake: (() => void) | null = null;
          let stopped = false;
          const listener: SessionEventListener = (event) => {
            events.push(event);
            wake?.();
          };
          const stop = (): void => {
            stopped = true;
            wake?.();
          };
          listeners.add(listener);
          controller.signal.addEventListener("abort", stop, { once: true });
          try {
            if (first) {
              first = false;
              queue = queue.then(() => execute(sessionInput.prompt));
            }
            for (;;) {
              while (events.length > 0) yield events.shift()!;
              if (stopped || controller.signal.aborted) break;
              await new Promise<void>((resolve) => { wake = resolve; });
              wake = null;
            }
          } finally {
            controller.signal.removeEventListener("abort", stop);
            listeners.delete(listener);
          }
        },
        async cancel() {
          controller.abort();
        },
      } satisfies WorkerHarnessSession;
    },
  };
}

export const CLAUDE_WORKER_SDK_VERSION = HARNESS_VERSION_CONTRACTS.claude.exactVersion;
