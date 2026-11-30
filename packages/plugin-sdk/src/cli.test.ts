import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { runPluginCli } from "./cli";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function outputBuffer() {
  return { stdout: [] as string[], stderr: [] as string[] };
}

describe("plugin CLI", () => {
  it("runs init -> validate -> pack -> inspect without network access", async () => {
    const root = await mkdtemp(join(tmpdir(), "htplugin-cli-"));
    temporaryDirectories.push(root);
    const project = join(root, "video-tools");
    const archive = join(root, "video-tools.htplugin");
    const output = await outputBuffer();

    expect(await runPluginCli([
      "init", project,
      "--package-id", "io.humanthread.video",
      "--display-name", "Video tools",
      "--node-type", "video.trim@1",
      "--runtime", "worker_process",
      "--json",
    ], output)).toBe(0);
    expect(JSON.parse(output.stdout.at(-1)!)).toMatchObject({ packageId: "io.humanthread.video" });

    expect(await runPluginCli(["validate", project, "--json"], output)).toBe(0);
    expect(JSON.parse(output.stdout.at(-1)!)).toMatchObject({ nodes: ["video.trim@1"] });

    expect(await runPluginCli(["pack", project, "--output", archive, "--json"], output)).toBe(0);
    const packed = JSON.parse(output.stdout.at(-1)!);
    expect(packed).toMatchObject({ archive, digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u) });

    expect(await runPluginCli(["inspect", archive, "--json"], output)).toBe(0);
    expect(JSON.parse(output.stdout.at(-1)!)).toMatchObject({ digest: packed.digest, packageId: "io.humanthread.video" });
  });

  it("returns a non-zero exit code and a stable error code for invalid input", async () => {
    const output = await outputBuffer();

    expect(await runPluginCli(["validate", "/does/not/exist", "--json"], output)).toBe(1);
    expect(JSON.parse(output.stderr.at(-1)!)).toMatchObject({ ok: false, code: "missing_manifest" });
  });

  it("prints human-readable summaries without requiring --json", async () => {
    const output = await outputBuffer();

    expect(await runPluginCli(["help"], output)).toBe(0);
    expect(output.stdout.join("\n")).toContain("ht-plugin init");
  });
});
