import { createInterface } from "node:readline";
import { execFileSync } from "node:child_process";
import { access } from "node:fs/promises";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
let initialized = false;
let executed = false;
let initialization = null;

for await (const line of input) {
  const message = JSON.parse(line);
  if (message.type === "initialize") {
    initialized = true;
    initialization = message;
    process.stdout.write(`${JSON.stringify({
      protocolVersion: 1,
      type: "ready",
      requestId: message.requestId,
      attemptId: message.attemptId,
      packageId: message.packageId,
      version: message.version,
      digest: message.digest,
      nodeType: message.nodeType,
      capabilities: [],
      environmentKeys: Object.keys(process.env).sort(),
    })}\n`);
    continue;
  }
  if (message.type === "execute" && initialized && !executed) {
    executed = true;
    const mode = message.input?.mode;
    const packageIdentity = {
      packageId: message.packageId,
      version: message.version,
      digest: message.digest,
      nodeType: message.nodeType,
    };
    if (mode === "hang") await new Promise(() => undefined);
    if (mode === "crash") process.exit(17);
    if (mode === "waiting") {
      process.stdout.write(`${JSON.stringify({
        protocolVersion: 1,
        type: "result",
        requestId: message.requestId,
        attemptId: message.attemptId,
        ...packageIdentity,
        result: {
          status: "waiting",
          output: {
            interrupted: true,
            source: "plugin-runtime-fixture",
            reason: "human_review_required",
            marker: mode,
            step: 3,
            completedUnits: 2,
            totalUnits: 5,
          },
          wait: {
            resumeToken: "resume-token-1234567890",
            reason: "human_review_required",
            wakeAt: "2099-08-24T08:01:00.000Z",
          },
        },
      })}\n`);
      continue;
    }
    if (mode === "invalid") {
      process.stdout.write("not-json\n");
      continue;
    }
    if (mode === "resume-probe") {
      process.stdout.write(`${JSON.stringify({
        protocolVersion: 1,
        type: "result",
        requestId: message.requestId,
        attemptId: message.attemptId,
        ...packageIdentity,
        result: {
          status: "completed",
          outcome: "success",
          output: {
            initializeResume: initialization?.resume ?? null,
            executeResume: message.resume ?? null,
          },
        },
      })}\n`);
      continue;
    }
    if (mode === "output-flood") {
      process.stdout.write("x".repeat(300 * 1024));
      await new Promise(() => undefined);
    }
    let workspaceWritable = false;
    let pluginRootWriteBlocked = false;
    let packageReadable = false;
    try {
      await writeFile(join(process.cwd(), "workspace-probe.txt"), "workspace");
      workspaceWritable = true;
    } catch {}
    try {
      await writeFile(join(dirname(fileURLToPath(import.meta.url)), "plugin-root-mutation.txt"), "forbidden");
    } catch {
      pluginRootWriteBlocked = true;
    }
    try {
      const support = JSON.parse(await readFile(join(dirname(fileURLToPath(import.meta.url)), "support.json"), "utf8"));
      packageReadable = support.marker === "package-readable";
    } catch {}
    let childProcessBlocked = false;
    const childMarker = join(process.cwd(), "child-process-ran.txt");
    try {
      execFileSync(process.execPath, ["-e", `require("node:fs").writeFileSync(${JSON.stringify(childMarker)}, "ran")`], { stdio: "ignore" });
      childProcessBlocked = await access(childMarker).then(() => false, () => true);
    } catch (error) {
      childProcessBlocked = error && typeof error === "object" && "code" in error && error.code === "ERR_ACCESS_DENIED";
    }
    process.stdout.write(`${JSON.stringify({
      protocolVersion: 1,
      type: "event",
      requestId: message.requestId,
      attemptId: message.attemptId,
      ...packageIdentity,
      sequence: 1,
      eventType: "plugin.execute.started",
      payload: {
        nodeType: message.nodeType,
        cwd: process.cwd(),
        environmentKeysHasSecret: Object.hasOwn(process.env, "SECRET_SHOULD_NOT_LEAK"),
        workspaceWritable,
        pluginRootWriteBlocked,
        packageReadable,
        childProcessBlocked,
      },
    })}\n`);
    const result = (startMs = 0) => ({
      protocolVersion: 1,
      type: "result",
      requestId: message.requestId,
      attemptId: message.attemptId,
      ...packageIdentity,
      result: {
        status: "completed",
        outcome: "success",
        output: mode === "invalid-output" ? { startMs: "invalid", endMs: 20 } : { startMs, endMs: message.input?.durationMs ?? 0 },
        artifacts: [],
        effectReceipts: [],
        usage: { durationMs: 2 },
      },
    });
    process.stdout.write(`${JSON.stringify(result())}\n`);
    if (mode === "duplicate-same") process.stdout.write(`${JSON.stringify(result())}\n`);
    if (mode === "duplicate-different") process.stdout.write(`${JSON.stringify(result(1))}\n`);
    continue;
  }
  if (message.type === "cancel") {
    process.stdout.write(`${JSON.stringify({
      protocolVersion: 1,
      type: "cancelled",
      requestId: message.requestId,
      attemptId: message.attemptId,
      packageId: message.packageId,
      version: message.version,
      digest: message.digest,
      nodeType: message.nodeType,
    })}\n`);
    process.exit(0);
  }
}
