import { describe, expect, it, vi } from "vitest";

import type { WorkerNormalizedRunEvent } from "./provider-harness";
import { createWorkerProviderHarness, providerHarnessEnvironment } from "./provider-harness";
import { createClaudeWorkerHarness } from "./claude-harness";
import { isWorkerProviderSessionHarness } from "./provider-harness";

const deepSeekChild = {
  stdout: (async function* () {})(),
  stderr: (async function* () {})(),
  write: vi.fn(),
  wait: vi.fn(async () => ({ code: 0, signal: null })),
  cancel: vi.fn(),
};

describe("Worker provider harness registry", () => {
  it("Claude stop等待查询退出而不是仅发出abort", async () => {
    let entered = false; let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const harness = createClaudeWorkerHarness({ cwd: "/task", model: "test", environment: {}, query: async function* () {
      entered = true; await gate; yield { type: "result", subtype: "success", result: {} };
    } });
    const turn = (async () => { for await (const event of harness.runTurn({ prompt: "test" })) { void event; } })();
    await vi.waitFor(() => expect(entered).toBe(true));
    let stopped = false;
    const stopping = harness.stop().then(() => { stopped = true; });
    await Promise.resolve(); expect(stopped).toBe(false);
    release(); await stopping; await turn;
  });

  it.each(["claude", "deepseek"] as const)("preserves managed Git trust and transport for %s without copying unrelated secrets", (provider) => {
    const environment = providerHarnessEnvironment(provider, {
      ambient: {GIT_CONFIG_GLOBAL:"/ambient/untrusted-config"}, stateDirectory:"/state",
      projectEnvironment:{GIT_CONFIG_GLOBAL:"/state/gitconfig",GIT_ASKPASS:"/state/askpass",GIT_TERMINAL_PROMPT:"0",HT_GIT_USERNAME:"worker",HT_GIT_TOKEN:"test-git-token",GIT_AUTHOR_NAME:"Worker",GIT_AUTHOR_EMAIL:"worker@example.com",GIT_TOKEN:"unrelated",DATABASE_URL:"unrelated",OPENAI_API_KEY:"other-provider"},
    });
    expect(environment).toMatchObject({GIT_CONFIG_GLOBAL:"/state/gitconfig",GIT_ASKPASS:"/state/askpass",GIT_TERMINAL_PROMPT:"0",HT_GIT_USERNAME:"worker",HT_GIT_TOKEN:"test-git-token",GIT_AUTHOR_NAME:"Worker",GIT_AUTHOR_EMAIL:"worker@example.com"});
    expect(environment).not.toHaveProperty("DATABASE_URL");
    expect(environment).not.toHaveProperty("GIT_TOKEN");
    expect(environment).not.toHaveProperty("OPENAI_API_KEY");
  });
  it("keeps Codex on its existing app-server path", () => {
    expect(createWorkerProviderHarness("codex", {
      cwd: "/repo",
      model: "gpt",
      environment: {},
      reportedVersions: {},
    })).toBeNull();
  });

  it("creates a DeepSeek ACP harness for the pinned version", async () => {
    const harness = createWorkerProviderHarness("deepseek", {
      cwd: "/repo",
      model: "deepseek",
      environment: { DSH_HOME: "/state/deepseek" },
      reportedVersions: { deepseek: "0.2.1-rc.2" },
      deepSeekSpawn: vi.fn(() => deepSeekChild),
    });
    expect(harness).not.toBeNull();
  });

  it("creates a Claude SDK harness when a query transport is available", () => {
    const harness = createWorkerProviderHarness("claude", {
      cwd: "/repo",
      model: "claude",
      environment: { CLAUDE_CONFIG_DIR: "/state/claude" },
      reportedVersions: { claude: "0.3.216" },
      claudeQuery: async function* () {},
    });
    expect(harness).not.toBeNull();
  });

  it("opens a persistent Claude session and resumes it for the next prompt", async () => {
    const prompts: Array<{ prompt: string; resume: unknown }> = [];
    const harness = createWorkerProviderHarness("claude", {
      cwd: "/repo",
      model: "claude",
      environment: {},
      reportedVersions: { claude: "0.3.216" },
      claudeQuery: async function* ({ prompt, options }) {
        prompts.push({ prompt, resume: options.resume });
        yield { type: "system", subtype: "init", session_id: "claude_session_1" };
        yield { type: "result", subtype: "success", result: {} };
      },
    });
    expect(harness).not.toBeNull();
    expect(isWorkerProviderSessionHarness(harness!)).toBe(true);
    if (!isWorkerProviderSessionHarness(harness!)) throw new Error("expected a session harness");
    const session = await harness.openSession({
      cwd: "/repo",
      prompt: "first",
      requestedSessionId: "requested",
    });
    const iterator = session.events()[Symbol.asyncIterator]();
    while ((await iterator.next()).value?.type !== "run.completed") { /* consume initial turn */ }
    await session.send("second");
    await iterator.return?.();

    expect(prompts).toEqual([
      { prompt: "first", resume: undefined },
      { prompt: "second", resume: "claude_session_1" },
    ]);
  });

  it("uses the production transports when tests inject none", () => {
    expect(createWorkerProviderHarness("deepseek", {
      cwd: "/repo",
      model: "deepseek",
      environment: {},
      reportedVersions: { deepseek: "0.2.1-rc.2" },
    })).not.toBeNull();
    expect(createWorkerProviderHarness("claude", {
      cwd: "/repo",
      model: "claude",
      environment: {},
      reportedVersions: { claude: "0.3.216" },
    })).not.toBeNull();
  });

  it("fails closed when the Harness version is missing", () => {
    expect(() => createWorkerProviderHarness("deepseek", {
      cwd: "/repo",
      model: "deepseek",
      environment: {},
      reportedVersions: {},
    })).toThrow(expect.objectContaining({ code: "harness_version_missing" }));
  });

  it("rejects a DeepSeek harness version drift before spawning", () => {
    const spawn = vi.fn(() => deepSeekChild);
    expect(() => createWorkerProviderHarness("deepseek", {
      cwd: "/repo",
      model: "deepseek",
      environment: {},
      reportedVersions: { deepseek: "0.2.2" },
      deepSeekSpawn: spawn,
    })).toThrow(expect.objectContaining({ code: "harness_version_mismatch" }));
    expect(spawn).not.toHaveBeenCalled();
  });

  it("passes checklist MCP to the DeepSeek ACP session in protocol form", async () => {
    const newSessionParams: unknown[] = [];
    const child = {
      ...deepSeekChild,
      write: vi.fn((line: string) => {
        const frame = JSON.parse(line) as { id: number; method: string; params?: unknown };
        if (frame.method === "session/new") newSessionParams.push(frame.params);
        queueMicrotask(() => {
          child.stdoutListener?.(`${JSON.stringify({
            jsonrpc: "2.0",
            id: frame.id,
            result: frame.method === "session/new" ? { sessionId: "dsh_checklist" } : {},
          })}\n`);
        });
      }),
    } as typeof deepSeekChild & { stdoutListener?: (chunk: string) => void };
    const harness = createWorkerProviderHarness("deepseek", {
      cwd: "/repo",
      model: "deepseek",
      environment: {},
      reportedVersions: { deepseek: "0.2.1-rc.2" },
      checklistMcp: {
        url: "https://platform.example.com/mcp",
        headers: { "x-worker-pool-session": "session-token" },
      },
      deepSeekSpawn: () => {
        let controller!: ReadableStreamDefaultController<string>;
        const stdout = new ReadableStream<string>({ start(value) { controller = value; } });
        child.stdoutListener = (chunk) => controller.enqueue(chunk);
        return { ...child, stdout };
      },
    });
    if (!harness || !isWorkerProviderSessionHarness(harness)) throw new Error("expected a session harness");
    const session = await harness.openSession({ cwd: "/repo", prompt: "first" });
    const iterator = session.events()[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.return?.();

    expect(newSessionParams).toContainEqual({
      cwd: "/repo",
      mcpServers: [{
        type: "http",
        name: "humanthread_checklist",
        url: "https://platform.example.com/mcp",
        headers: [{ name: "x-worker-pool-session", value: "session-token" }],
      }],
    });
  });

  it("keeps DeepSeek on one ACP session for the initial and follow-up prompts", async () => {
    const methods: Array<{ method: string; sessionId: unknown; text: unknown }> = [];
    const child = {
      ...deepSeekChild,
      write: vi.fn((line: string) => {
        const frame = JSON.parse(line) as {
          id: number;
          method: string;
          params?: { sessionId?: string; prompt?: Array<{ text?: string }> };
        };
        methods.push({ method: frame.method, sessionId: frame.params?.sessionId, text: frame.params?.prompt?.[0]?.text });
        queueMicrotask(() => {
          if (frame.method === "initialize") {
            child.stdoutListener?.(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {} })}\n`);
          } else if (frame.method === "session/new") {
            child.stdoutListener?.(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "dsh_session_1" } })}\n`);
          } else if (frame.method === "session/prompt") {
            child.stdoutListener?.(`${JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } },
            })}\n`);
            child.stdoutListener?.(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } })}\n`);
          }
        });
      }),
    } as typeof deepSeekChild & { stdoutListener?: (chunk: string) => void };
    const harness = createWorkerProviderHarness("deepseek", {
      cwd: "/repo",
      model: "deepseek",
      environment: {},
      reportedVersions: { deepseek: "0.2.1-rc.2" },
      deepSeekSpawn: () => {
        let controller!: ReadableStreamDefaultController<string>;
        const stdout = new ReadableStream<string>({ start(value) { controller = value; } });
        child.stdoutListener = (chunk) => controller.enqueue(chunk);
        return { ...child, stdout };
      },
    });
    expect(harness).not.toBeNull();
    if (!isWorkerProviderSessionHarness(harness!)) throw new Error("expected a session harness");
    const session = await harness.openSession({ cwd: "/repo", prompt: "first", requestedSessionId: "requested" });
    const iterator = session.events()[Symbol.asyncIterator]();
    while ((await iterator.next()).value?.type !== "run.completed") { /* consume initial turn */ }
    await session.send("second");
    await iterator.return?.();

    expect(methods.filter((entry) => entry.method === "session/new")).toHaveLength(1);
    expect(methods.filter((entry) => entry.method === "session/prompt")).toEqual([
      { method: "session/prompt", sessionId: "dsh_session_1", text: "first" },
      { method: "session/prompt", sessionId: "dsh_session_1", text: "second" },
    ]);
  });

  it("streams a follow-up DeepSeek ACP turn from the same persistent events iterator", async () => {
    const streamed: Array<{ close: (() => void) | undefined; chunks: string[] }> = [];
    const child = {
      ...deepSeekChild,
      write: vi.fn((line: string) => {
        const frame = JSON.parse(line) as { id: number; method: string };
        streamed[0]?.chunks.push(frame.method === "initialize"
          ? `${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {} })}\n`
          : frame.method === "session/new"
            ? `${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "dsh_session_multi" } })}\n`
            : "");
        streamed[0]?.close?.();
      }),
    } as typeof deepSeekChild;
    const harness = createWorkerProviderHarness("deepseek", {
      cwd: "/repo",
      model: "deepseek",
      environment: {},
      reportedVersions: { deepseek: "0.2.1-rc.2" },
      deepSeekSpawn: () => ({
        ...child,
        stdout: {
          [Symbol.asyncIterator]() {
            const state: { chunks: string[]; close: (() => void) | undefined } = { chunks: [], close: undefined };
            streamed.push(state);
            return {
              next: async () => {
                while (state.chunks.length === 0) {
                  await new Promise<void>((resolve) => { state.close = resolve; });
                  state.close = undefined;
                }
                const value = state.chunks.shift();
                return value === undefined ? { done: true, value: undefined } : { done: false, value };
              },
              return: async () => ({ done: true, value: undefined }),
            };
          },
        },
      }),
    });
    if (!harness || !isWorkerProviderSessionHarness(harness)) throw new Error("expected a session harness");
    const session = await harness.openSession({ cwd: "/repo", prompt: "first", requestedSessionId: "requested" });
    const events: WorkerNormalizedRunEvent[] = [];
    const iterator = session.events()[Symbol.asyncIterator]();
    events.push((await iterator.next()).value as WorkerNormalizedRunEvent);
    await vi.waitFor(() => expect(child.write).toHaveBeenCalledWith(expect.stringContaining('"session/prompt"')));

    const firstFrame = JSON.parse(String(child.write.mock.calls.find(([line]) => String(line).includes('"session/prompt"'))?.[0]));
    streamed[0]?.chunks.push(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first reply" } } },
      })}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", id: firstFrame.id, result: { stopReason: "end_turn" } })}\n`,
    );
    streamed[0]?.close?.();
    events.push((await iterator.next()).value as WorkerNormalizedRunEvent);
    events.push((await iterator.next()).value as WorkerNormalizedRunEvent);

    await session.send("second");
    await vi.waitFor(() => expect(child.write).toHaveBeenCalledWith(expect.stringContaining('"text":"second"')));
    const secondFrame = JSON.parse(String(child.write.mock.calls.find(([line]) => String(line).includes('"text":"second"'))?.[0]));
    streamed[0]?.chunks.push(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "second reply" } } },
      })}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", id: secondFrame.id, result: { stopReason: "end_turn" } })}\n`,
    );
    streamed[0]?.close?.();
    events.push((await iterator.next()).value as WorkerNormalizedRunEvent);
    events.push((await iterator.next()).value as WorkerNormalizedRunEvent);
    await iterator.return?.();

    expect(events).toEqual([
      { type: "run.started", providerSessionId: "dsh_session_multi", providerTransport: "deepseek_acp" },
      { type: "agent.message.completed", text: "first reply" },
      { type: "run.completed", result: "first reply" },
      { type: "agent.message.completed", text: "second reply" },
      { type: "run.completed", result: "second reply" },
    ]);
  });

  it("isolates credentials and state directories by provider", () => {
    const ambient = {
      PATH: "/usr/bin",
      DSH_HOME: "/ambient/deepseek",
      DEEPSEEK_API_KEY: "deepseek-ambient",
      ANTHROPIC_API_KEY: "claude-ambient",
      OPENAI_API_KEY: "codex-ambient",
    };
    const project = {
      DEEPSEEK_API_KEY: "deepseek-project",
      ANTHROPIC_API_KEY: "claude-project",
      OPENAI_API_KEY: "codex-project",
      GIT_TOKEN: "git-secret",
    };

    expect(providerHarnessEnvironment("deepseek", {
      ambient,
      projectEnvironment: project,
      apiKey: "deepseek-claim",
      stateDirectory: "/state",
    })).toMatchObject({
      PATH: "/usr/bin",
      DSH_HOME: "/ambient/deepseek",
      DEEPSEEK_API_KEY: "deepseek-claim",
    });
    const deepseek = providerHarnessEnvironment("deepseek", {
      ambient: {},
      projectEnvironment: project,
      stateDirectory: "/state",
    });
    expect(deepseek).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(deepseek).not.toHaveProperty("OPENAI_API_KEY");
    expect(deepseek).not.toHaveProperty("GIT_TOKEN");

    const claude = providerHarnessEnvironment("claude", {
      ambient: {},
      projectEnvironment: project,
      apiKey: "claude-claim",
      stateDirectory: "/state",
    });
    expect(claude).toMatchObject({
      CLAUDE_CONFIG_DIR: "/state/claude",
      ANTHROPIC_API_KEY: "claude-claim",
    });
    expect(claude).not.toHaveProperty("DEEPSEEK_API_KEY");
    expect(claude).not.toHaveProperty("OPENAI_API_KEY");
  });
});
