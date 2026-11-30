import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

export async function execute(input, config = {}) {
  const startMs = Number(config.startMs ?? 0);
  const endMs = Number(config.endMs ?? input.durationMs);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs < 0 || endMs <= startMs) {
    throw new Error("invalid_trim_interval");
  }
  return {
    status: "completed",
    outcome: "success",
    output: {
      asset: input.asset,
      startMs,
      endMs,
      durationMs: endMs - startMs,
    },
  };
}

export async function runProtocol(stream = process.stdin, output = process.stdout) {
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let initialized = null;
  for await (const line of lines) {
    const message = JSON.parse(line);
    if (message.type === "initialize") {
      initialized = message;
      output.write(`${JSON.stringify({
        protocolVersion: 1,
        type: "ready",
        requestId: message.requestId,
        attemptId: message.attemptId,
        packageId: message.packageId,
        version: message.version,
        digest: message.digest,
        nodeType: message.nodeType,
        capabilities: [],
      })}\n`);
      continue;
    }
    if (message.type === "execute") {
      if (!initialized) throw new Error("plugin_not_initialized");
      const result = await execute(message.input, message.config);
      output.write(`${JSON.stringify({
        protocolVersion: 1,
        type: "result",
        requestId: message.requestId,
        attemptId: message.attemptId,
        packageId: message.packageId,
        version: message.version,
        digest: message.digest,
        nodeType: message.nodeType,
        result,
      })}\n`);
      return;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runProtocol();
}
