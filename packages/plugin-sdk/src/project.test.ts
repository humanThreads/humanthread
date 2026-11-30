import { mkdtemp, readFile, rm, stat, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

import { afterEach, describe, expect, it } from "vitest";

import { initPluginProject, validatePluginProject } from "./project";
import { packPluginPackage } from "./package";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporaryProject() {
  const parent = await mkdtemp(join(tmpdir(), "htplugin-project-"));
  temporaryDirectories.push(parent);
  return { parent, directory: join(parent, "video-tools") };
}

describe("plugin project lifecycle", () => {
  it("initializes an offline example project without network access", async () => {
    const { directory } = await temporaryProject();

    const result = await initPluginProject({
      directory,
      packageId: "io.humanthread.video",
      displayName: "Video tools",
      nodeType: "video.trim@1",
      runtimeKind: "worker_process",
    });

    expect(result).toMatchObject({ directory, packageId: "io.humanthread.video" });
    expect(JSON.parse(await readFile(join(directory, "humanthread-plugin.json"), "utf8"))).toMatchObject({
      packageId: "io.humanthread.video",
      nodes: [{ nodeType: "video.trim@1", executionTarget: "worker" }],
    });
    await expect(stat(join(directory, "dist/index.js"))).resolves.toMatchObject({ isFile: expect.any(Function) });
    await expect(stat(join(directory, "schemas/input.json"))).resolves.toBeDefined();
    await expect(stat(join(directory, "LICENSE"))).resolves.toBeDefined();
  });

  it("refuses to overwrite a non-empty target directory", async () => {
    const { directory } = await temporaryProject();
    await mkdir(directory, { recursive: true });
    await import("node:fs/promises").then(({ writeFile }) => writeFile(join(directory, "existing.txt"), "keep"));

    await expect(initPluginProject({
      directory,
      packageId: "io.humanthread.video",
      displayName: "Video tools",
      nodeType: "video.trim@1",
      runtimeKind: "worker_process",
    })).rejects.toMatchObject({ code: "target_not_empty" });
  });

  it("validates the initialized project and reports deterministic summary data", async () => {
    const { directory } = await temporaryProject();
    await initPluginProject({
      directory,
      packageId: "io.humanthread.video",
      displayName: "Video tools",
      nodeType: "video.trim@1",
      runtimeKind: "worker_process",
    });

    await expect(validatePluginProject({ directory })).resolves.toMatchObject({
      packageId: "io.humanthread.video",
      version: "0.1.0",
      nodes: ["video.trim@1"],
    });
  });

  it("runs the initialized worker protocol entry in an isolated process", async () => {
    const { parent, directory } = await temporaryProject();
    await initPluginProject({
      directory,
      packageId: "io.humanthread.video",
      displayName: "Video tools",
      nodeType: "video.trim@1",
      runtimeKind: "worker_process",
    });
    const archive = join(parent, "plugin.htplugin");
    const packed = await packPluginPackage({ directory, output: archive });
    const pluginRoot = join(parent, "package");
    await import("node:fs/promises").then(({ mkdir: makeDirectory }) => makeDirectory(pluginRoot));
    await import("node:fs/promises").then(({ cp }) => cp(directory, pluginRoot, { recursive: true }));

    const identity = {
      requestId: "request-1",
      attemptId: "attempt-1",
      packageId: "io.humanthread.video",
      version: "0.1.0",
      digest: packed.digest,
      nodeType: "video.trim@1",
    };
    const script = join(pluginRoot, "dist/index.js");
    const child = spawn(process.execPath, [script], { cwd: pluginRoot, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    const exit = new Promise<number | null>((resolve) => child.on("exit", resolve));
    child.stdin.write(`${JSON.stringify({ type: "initialize", ...identity })}\n`);
    child.stdin.write(`${JSON.stringify({ type: "execute", ...identity, input: { value: 7 }, config: {} })}\n`);
    child.stdin.end();
    expect(await exit).toBe(0);
    expect(stdout.trim().split("\n").map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ type: "ready" }),
      expect.objectContaining({ type: "result", result: { status: "completed", outcome: "success", output: { value: 7 } } }),
    ]);
  });

  it("fails closed when a schema digest does not match its file", async () => {
    const { directory } = await temporaryProject();
    await initPluginProject({
      directory,
      packageId: "io.humanthread.video",
      displayName: "Video tools",
      nodeType: "video.trim@1",
      runtimeKind: "worker_process",
    });
    await import("node:fs/promises").then(({ writeFile }) => writeFile(join(directory, "schemas/input.json"), '{"type":"string"}\n'));

    await expect(validatePluginProject({ directory })).rejects.toMatchObject({ code: "file_digest_mismatch" });
  });
});
