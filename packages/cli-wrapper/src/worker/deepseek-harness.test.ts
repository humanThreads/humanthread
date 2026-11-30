import { describe, expect, it } from "vitest";

import { createDeepSeekWorkerHarness } from "./deepseek-harness";
import type { WorkerNormalizedRunEvent } from "./provider-harness";

type Frame = { id: number; method: string; params?: { prompt?: { text: string }[] } };
type Fixture = { reply(value: Record<string, unknown>): void; error(message: string): void; chunk(text: string, sessionId?: string): void;
  tool(): void; end(stopReason?: string): void; close(): void; burst(fn: () => void): void };

function createFixture(onPrompt: (request: Frame, fixture: Fixture) => void, signal?: AbortSignal) {
  let stdout!: ReadableStreamDefaultController<string>;
  let closed = false;
  let burst: string[] | undefined;
  function close() {
    if (!closed) { closed = true; stdout.close(); }
  }
  function send(data: unknown) {
    const frame = `${JSON.stringify({ jsonrpc: "2.0", ...data as object })}\n`;
    if (burst) burst.push(frame);
    else stdout.enqueue(frame);
  }
  return createDeepSeekWorkerHarness({
    cwd: "/fixture", environment: {}, reportedVersion: "0.2.1-rc.2", ...(signal && { signal }),
    spawn: () => ({
      stdout: new ReadableStream<string>({ start(controller) { stdout = controller; } }),
      stderr: (async function* () {})(),
      wait: async () => ({ code: 0, signal: null }), cancel: close,
      write(line) {
        const frame = JSON.parse(line) as Frame;
        const reply = (value: Record<string, unknown>) => send({ id: frame.id, result: value });
        if (frame.method === "initialize") reply({});
        else if (frame.method === "session/new") reply({ sessionId: "fixture-session" });
        else if (frame.method === "session/prompt") {
          onPrompt(frame, {
            reply,
            error: (message) => send({ id: frame.id, error: { code: -32000, message, data: { details: message } } }),
            chunk: (text, sessionId = "fixture-session") => send({ method: "session/update", params: {
              sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
            } }),
            tool: () => send({ method: "session/update", params: { sessionId: "fixture-session", update: {
              sessionUpdate: "tool_call", title: "fixture-tool", status: "completed",
            } } }),
            end: (stopReason = "end_turn") => reply({ stopReason, usage: { outputTokens: 7 } }),
            close,
            burst(fn) {
              burst = [];
              fn();
              const combined = burst.join("");
              burst = undefined;
              stdout.enqueue(combined);
            },
          });
        }
      },
    }),
  });
}

async function finish(iterator: AsyncIterator<WorkerNormalizedRunEvent>) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const events: WorkerNormalizedRunEvent[] = [];
        for (;;) {
          const next = await iterator.next();
          if (next.done) return events;
          events.push(next.value);
        }
      })(),
      new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("单步迭代器收到终止后仍等待")), 250); }),
    ]);
  } finally { clearTimeout(timeout); }
}

const schema = { type: "object", required: ["status"], properties: { status: { const: "SUCCESS" } } };

describe("DeepSeek ACP 本地单步", () => {
  it.each([["end_turn", "run.completed"], ["cancelled", "run.cancelled"], ["max_tokens", "run.failed"]])(
    "%s 仅发一个终止事件，并在 stdout 仍开放时结束迭代", async (stopReason, expected) => {
      const harness = createFixture((_frame, { burst, chunk, end }) => burst(() => {
        chunk("第一段"); chunk(" 第二段"); end(stopReason); chunk("迟到通知");
      }));
      try {
        await harness.start();
        const events = await finish(harness.runTurn({ prompt: "测试" })[Symbol.asyncIterator]());
        expect(events.map(({ type }) => type)).toEqual(["run.started", "agent.message.completed", "agent.message.completed", expected]);
        if (stopReason === "end_turn") {
          expect(events.at(-1)).toEqual({ type: "run.completed", result: "第一段 第二段", usage: { outputTokens: 7 } });
        }
      } finally { await harness.stop(); }
    },
  );

  it("只拼接受管会话的实际消息，并将完整 Schema 交给模型后返回结构化对象", async () => {
    let sent: string | undefined;
    const harness = createFixture((frame, { chunk, tool, end }) => {
      sent = frame.params?.prompt?.[0]?.text;
      chunk("{\"sta"); tool(); chunk("不能混入结果", "other-session"); chunk('tus":"SUCCESS"}'); end();
    });
    try {
      await harness.start();
      const iterator = harness.runTurn({ prompt: "只生成验收说明", structuredOutputSchema: schema })[Symbol.asyncIterator]();
      const seen: WorkerNormalizedRunEvent[] = [];
      for (;;) {
        const next = await iterator.next();
        if (next.done) break;
        seen.push(next.value);
        if (next.value.type === "run.completed") break;
      }
      await iterator.return?.();
      expect(sent).toContain(JSON.stringify(schema));
      expect(seen).not.toContainEqual({ type: "agent.message.completed", text: "不能混入结果" });
      expect(seen.at(-1)).toEqual({ type: "run.completed", result: { status: "SUCCESS" }, usage: { outputTokens: 7 } });
    } finally { await harness.stop(); }
  });

  it.each(["", "[]", '{"status":"SUCCESS"', '{"status":"WRONG"}', '{"status":"SUCCESS"}{"status":"SUCCESS"}'])(
    "结构化输出 %j 不可冒充成功", async (text) => {
      const harness = createFixture((_frame, { chunk, end }) => { if (text) chunk(text); end(); });
      try {
        await harness.start();
        const iterator = harness.runTurn({ prompt: "输出对象", structuredOutputSchema: schema })[Symbol.asyncIterator]();
        let final: WorkerNormalizedRunEvent | undefined;
        while (true) {
          const next = await iterator.next();
          if (next.done) break;
          if (next.value.type === "run.completed" || next.value.type === "run.failed") { final = next.value; break; }
        }
        await iterator.return?.();
        expect(final).toMatchObject({ type: "run.failed", errorCode: "stage_result_invalid" });
      } finally { await harness.stop(); }
    },
  );

  it.each(["rpc-error", "unknown-stop"])("收到 %s 时终止且不回显提供者诊断内容", async (mode) => {
    const harness = createFixture((_frame, { error, end }) => {
      if (mode === "rpc-error") error("内部参数样例不应回显");
      else end("内部参数样例不应回显");
    });
    try {
      await harness.start();
      const events = await finish(harness.runTurn({ prompt: "测试错误" })[Symbol.asyncIterator]());
      expect(events.at(-1)).toMatchObject({ type: "run.failed", errorCode: "provider_error" });
      expect(JSON.stringify(events)).not.toContain("内部参数样例不应回显");
    } finally { await harness.stop(); }
  });

  it("进程退出或上游主动取消时不依赖下一条帧才能结束", async () => {
    const exited = createFixture((_frame, { close }) => close());
    const controller = new AbortController();
    const cancelled = createFixture(() => controller.abort(), controller.signal);
    try {
      await exited.start();
      await cancelled.start();
      expect((await finish(exited.runTurn({ prompt: "退出" })[Symbol.asyncIterator]())).at(-1)).toMatchObject({ type: "run.failed", errorCode: "provider_protocol_error" });
      expect((await finish(cancelled.runTurn({ prompt: "取消" })[Symbol.asyncIterator]())).at(-1)).toEqual({ type: "run.cancelled" });
    } finally { await exited.stop(); await cancelled.stop(); }
  });

  it("不加载外部 Schema，保留符合 Schema 的 Stage 失败状态且拒绝超限结果", async () => {
    const failed = { status: "NEEDS_CLARIFICATION", execId: "fixture-exec", issueType: "missing_input", summary: "缺输入" };
    let prompts = 0;
    const harness = createFixture((frame, { chunk, end }) => {
      prompts++;
      const sent = frame.params?.prompt?.[0]?.text ?? "";
      if (sent.startsWith("超限")) { chunk("a".repeat(262_144)); chunk("b"); }
      else chunk(JSON.stringify(failed));
      end();
    });
    try {
      await harness.start();
      const run = (prompt: string, structuredOutputSchema?: unknown) =>
        finish(harness.runTurn({ prompt, structuredOutputSchema })[Symbol.asyncIterator]());
      expect((await run("不加载外部定义", { $ref: "https://fixture.invalid/schema" })).at(-1)).toMatchObject({ type: "run.failed", errorCode: "provider_protocol_error" });
      expect(prompts).toBe(0);
      expect((await run("超限")).at(-1)).toMatchObject({ type: "run.failed", errorCode: "stage_result_invalid" });
      expect((await run("无法交付", { ...schema, properties: { status: { enum: ["SUCCESS", "NEEDS_CLARIFICATION"] } } })).at(-1)).toEqual({ type: "run.completed", result: failed, usage: { outputTokens: 7 } });
    } finally { await harness.stop(); }
  });

  it.each([["", null], ['{}', '{}']])("无 Schema 时只交付真实内容：%j", async (text, result) => {
    const harness = createFixture((_frame, { chunk, end }) => { if (text) chunk(text); end(); });
    try {
      await harness.start();
      const events = await finish(harness.runTurn({ prompt: "自由输出" })[Symbol.asyncIterator]());
      expect(events.at(-1)).toEqual({ type: "run.completed", result, usage: { outputTokens: 7 } });
    } finally { await harness.stop(); }
  });
});
