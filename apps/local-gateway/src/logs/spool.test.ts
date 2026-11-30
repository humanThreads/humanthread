import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createLogSpool } from "./spool";

const RELATIVE = `${"a".repeat(32)}/delivery-platform/HT100143/attempt-1/worker.jsonl`;
const OTHER_RELATIVE = `${"a".repeat(32)}/delivery-platform/HT100143/attempt-2/worker.jsonl`;

let roots: string[] = [];

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "gateway-logs-spool-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  roots = [];
});

describe("createLogSpool", () => {
  it("writes spooled lines under /data/logs-spool and records events", async () => {
    const spoolRoot = join(await tempRoot(), "logs-spool");
    const spool = createLogSpool({ spoolRoot });
    const result = await spool.append({ relativePath: RELATIVE, content: "{\"seq\":1}\n" });

    expect(result.spoolPath.startsWith(spoolRoot)).toBe(true);
    expect(await readFile(result.spoolPath, "utf8")).toBe("{\"seq\":1}\n");
    expect(await spool.usage()).toMatchObject({ files: 1 });
    expect((await spool.events()).map((event) => event.type)).toEqual(["spool_write"]);
    await spool.append({ relativePath: RELATIVE, content: "{\"seq\":2}\n" });
    expect(await spool.usage()).toMatchObject({ files: 1 });
    expect((await spool.events()).filter((event) => event.type === "spool_write")).toHaveLength(2);
  });

  it("caps the spool at maxBytes by evicting the oldest file and recording it", async () => {
    const spoolRoot = join(await tempRoot(), "logs-spool");
    const spool = createLogSpool({ spoolRoot, maxBytes: 120 });
    const first = await spool.append({ relativePath: RELATIVE, content: "a".repeat(100) });
    const second = await spool.append({ relativePath: OTHER_RELATIVE, content: "b".repeat(100) });

    const usage = await spool.usage();
    expect(usage.bytes).toBeLessThanOrEqual(120);
    expect(usage.files).toBe(1);
    const events = await spool.events();
    const evicted = events.filter((event) => event.type === "spool_evicted");
    expect(evicted).toHaveLength(1);
    expect(evicted[0]?.path).toBe(RELATIVE);
    expect(evicted[0]?.bytes).toBeGreaterThan(0);
    await expect(readFile(first.spoolPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(second.spoolPath, "utf8")).toBe("b".repeat(100));
  });

  it("drains spooled files back to /logs preserving relative paths and appending existing files", async () => {
    const root = await tempRoot();
    const logsRoot = join(root, "logs");
    const spool = createLogSpool({ spoolRoot: join(root, "spool") });
    await spool.append({ relativePath: RELATIVE, content: "line-1\n" });

    const firstDrain = await spool.drain({ logsRoot });
    expect(firstDrain).toMatchObject({ moved: 1, failed: 0, bytes: 7 });
    expect(await readFile(join(logsRoot, RELATIVE), "utf8")).toBe("line-1\n");
    expect(await spool.usage()).toMatchObject({ files: 0 });
    expect((await spool.events()).some((event) => event.type === "spool_recovered")).toBe(true);

    await spool.append({ relativePath: RELATIVE, content: "line-3\n" });
    const secondDrain = await spool.drain({ logsRoot });
    expect(secondDrain).toMatchObject({ moved: 1, failed: 0 });
    expect(await readFile(join(logsRoot, RELATIVE), "utf8")).toBe("line-1\nline-3\n");
  });

  it("rejects path traversal and absolute relative paths", async () => {
    const spool = createLogSpool({ spoolRoot: join(await tempRoot(), "spool") });
    for (const relativePath of ["../escape/worker.jsonl", "/etc/worker.jsonl", "a/../../b/worker.jsonl", ""]) {
      await expect(spool.append({ relativePath, content: "x" })).rejects.toMatchObject({
        code: "gateway_logs_path_invalid",
      });
    }
  });

  it("uses a 2GB default capacity limit", async () => {
    const spool = createLogSpool({ spoolRoot: join(await tempRoot(), "spool") });
    expect(spool.maxBytes).toBe(2 * 1024 * 1024 * 1024);
  });
});
