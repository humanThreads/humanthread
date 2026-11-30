import assert from "node:assert/strict";
import test from "node:test";
import { PassThrough } from "node:stream";

import { execute, runProtocol } from "./dist/index.js";

test("returns a deterministic normalized trim interval", async () => {
  assert.deepEqual(await execute({ asset: "asset_1", durationMs: 5_000 }, { startMs: 1_000, endMs: 4_000 }), {
    status: "completed",
    outcome: "success",
    output: { asset: "asset_1", startMs: 1_000, endMs: 4_000, durationMs: 3_000 },
  });
});

test("fails closed for invalid intervals", async () => {
  await assert.rejects(() => execute({ asset: "asset_1", durationMs: 5_000 }, { startMs: 4_000, endMs: 1_000 }), /invalid_trim_interval/u);
});

test("serves the worker process protocol over stdin and stdout", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let response = "";
  output.on("data", (chunk) => { response += chunk.toString(); });
  const running = runProtocol(input, output);
  const identity = {
    requestId: "request_1",
    attemptId: "attempt_1",
    packageId: "io.humanthread.examples.video-trim",
    version: "0.1.0",
    digest: `sha256:${"a".repeat(64)}`,
    nodeType: "io.humanthread.examples.video.trim@1",
  };
  input.write(`${JSON.stringify({ type: "initialize", ...identity })}\n`);
  input.write(`${JSON.stringify({ type: "execute", ...identity, input: { asset: "asset_1", durationMs: 5_000 }, config: { startMs: 1_000, endMs: 4_000 } })}\n`);
  input.end();
  await running;

  const messages = response.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(messages[0].type, "ready");
  assert.equal(messages[1].type, "result");
  assert.deepEqual(messages[1].result.output, { asset: "asset_1", startMs: 1_000, endMs: 4_000, durationMs: 3_000 });
});
