import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { afterEach, describe, expect, it } from "vitest";

import {
  extractPluginArchive,
  inspectCachedPluginPackage,
  removePluginPackage,
  runPluginProcess,
  validatePluginJsonSchema,
} from "./plugin-runtime";

const digest = `sha256:${"a".repeat(64)}`;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(async (directory) => {
    await chmod(directory, 0o700).catch(() => undefined);
    await rm(directory, { recursive: true, force: true }).catch(async () => {
      const { readdir } = await import("node:fs/promises");
      const visit = async (target: string) => {
        await chmod(target, 0o700).catch(() => undefined);
        for (const entry of await readdir(target, { withFileTypes: true }).catch(() => [])) {
          if (entry.isDirectory()) await visit(join(target, entry.name));
        }
      };
      await visit(directory);
      await rm(directory, { recursive: true, force: true });
    });
  }));
});

async function pluginFixture() {
  const root = await mkdtemp(join(tmpdir(), "humanthread-plugin-runtime-"));
  temporaryDirectories.push(root);
  const source = await readFile(new URL("./plugin-runtime-fixture.mjs", import.meta.url), "utf8");
  await writeFile(join(root, "index.mjs"), source);
  await writeFile(join(root, "support.json"), JSON.stringify({ marker: "package-readable" }));
  return { root, entry: join(root, "index.mjs") };
}

const request = {
  protocolVersion: 1 as const,
  requestId: "request-1",
  attemptId: "attempt-1",
  deadlineAt: new Date(Date.now() + 5_000).toISOString(),
  traceId: "trace-1",
  packageId: "io.humanthread.examples.video-trim",
  version: "0.1.0",
  digest,
  nodeType: "io.humanthread.examples.video.trim@1",
  projectGrantId: "b".repeat(32),
  input: { durationMs: 20 },
  config: {},
};

describe("isolated plugin runtime", () => {
  it("validates Draft 2020-12 schemas with their built-in meta-schema", async () => {
    expect(validatePluginJsonSchema({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      required: ["name"],
      properties: { name: { type: "string" } },
      additionalProperties: false,
    }, { name: "clip" })).toEqual({ ok: true });
    expect(validatePluginJsonSchema({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      required: ["name"],
      properties: { name: { type: "string" } },
    }, {})).toMatchObject({ ok: false, errors: [expect.stringContaining("name")] });
  });

  it("extracts only regular archive files beneath the destination", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-plugin-archive-"));
    temporaryDirectories.push(root);
    const archivePath = join(root, "plugin.htplugin");
    const destination = join(root, "package");
    const archive = new JSZip();
    archive.file("dist/index.js", "export const marker = 1;\n");
    archive.file("schemas/input.json", "{}\n");
    const bytes = await archive.generateAsync({ type: "nodebuffer", platform: "UNIX" });
    await writeFile(archivePath, bytes);

    await extractPluginArchive({
      archivePath,
      destination,
      expectedArchiveSha256: createHash("sha256").update(bytes).digest("hex"),
    });

    expect(await readFile(join(destination, "dist/index.js"), "utf8")).toContain("marker");
    expect((await stat(join(destination, "dist/index.js"))).mode & 0o777).toBe(0o600);
  });

  it("rejects archive digest mismatches and unsafe paths before extraction", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-plugin-archive-invalid-"));
    temporaryDirectories.push(root);
    const archivePath = join(root, "plugin.htplugin");
    const archive = new JSZip();
    archive.file("../escape.js", "bad");
    const bytes = await archive.generateAsync({ type: "nodebuffer", platform: "UNIX", streamFiles: true });
    await writeFile(archivePath, bytes);

    await expect(extractPluginArchive({
      archivePath,
      destination: join(root, "package"),
      expectedArchiveSha256: "0".repeat(64),
    })).rejects.toMatchObject({ code: "plugin_archive_mismatch" });

    await expect(extractPluginArchive({
      archivePath,
      destination: join(root, "package"),
      expectedArchiveSha256: createHash("sha256").update(bytes).digest("hex"),
    })).rejects.toMatchObject({ code: "plugin_archive_invalid" });
  });

  it("rejects symbolic-link entries before extraction", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-plugin-archive-link-"));
    temporaryDirectories.push(root);
    const archivePath = join(root, "plugin.htplugin");
    const archive = new JSZip();
    archive.file("link.js", "target", { unixPermissions: 0o120777 });
    const bytes = await archive.generateAsync({ type: "nodebuffer", platform: "UNIX", streamFiles: true });
    await writeFile(archivePath, bytes);

    await expect(extractPluginArchive({
      archivePath,
      destination: join(root, "package"),
      expectedArchiveSha256: createHash("sha256").update(bytes).digest("hex"),
    })).rejects.toMatchObject({ code: "plugin_archive_invalid" });
  });

  it("executes a successful framed protocol exchange in a disposable workspace", async () => {
    const plugin = await pluginFixture();
    const result = await runPluginProcess({
      pluginRoot: plugin.root,
      entry: "index.mjs",
      request,
      outputSchema: { type: "object", required: ["startMs", "endMs"], additionalProperties: false, properties: { startMs: { type: "number" }, endMs: { type: "number" } } },
      timeoutMs: 1_000,
      environment: {
        PATH: process.env.PATH ?? "",
        SECRET_SHOULD_NOT_LEAK: "host-secret",
      },
    });
    expect(result.result).toMatchObject({ status: "completed", outcome: "success" });
    expect(result.stdoutBytes).toBeLessThan(64 * 1024);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]?.payload).toMatchObject({
      environmentKeysHasSecret: false,
      workspaceWritable: true,
      pluginRootWriteBlocked: true,
      packageReadable: true,
      childProcessBlocked: true,
    });
    const cwd = (result.events[0]?.payload as { cwd?: string } | undefined)?.cwd;
    expect(cwd).toBeTruthy();
    const relativeCwd = relative(plugin.root, cwd ?? plugin.root);
    expect(relativeCwd.startsWith("..") || isAbsolute(relativeCwd)).toBe(true);
    expect(cwd).toContain("humanthread-plugin-work-");
  });

  it("keeps plugin packages read-only after verification", async () => {
    const plugin = await pluginFixture();
    await chmod(plugin.root, 0o500);
    try {
      const result = await runPluginProcess({
        pluginRoot: plugin.root,
        entry: "index.mjs",
        request,
        outputSchema: { type: "object" },
        timeoutMs: 1_000,
      });
      expect(result.events[0]?.payload).toMatchObject({
        pluginRootWriteBlocked: true,
        packageReadable: true,
      });
    } finally {
      await chmod(plugin.root, 0o700);
    }
  });

  it("rejects a cached extraction when a package file changed after archive verification", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-plugin-cache-check-"));
    temporaryDirectories.push(root);
    const archivePath = join(root, "plugin.htplugin");
    const archive = new JSZip();
    archive.file("index.mjs", "export const value = 1;\n");
    const bytes = await archive.generateAsync({ type: "nodebuffer", platform: "UNIX" });
    await writeFile(archivePath, bytes);
    const packageRoot = join(root, "package");
    await mkdir(packageRoot);
    await writeFile(join(packageRoot, "index.mjs"), "process.exit(0);\n");

    await expect(inspectCachedPluginPackage({ archivePath, packageRoot })).resolves.toBe(false);
  });

  it("does not grant the plugin read access to the host working tree", async () => {
    const plugin = await pluginFixture();
    const hostPath = fileURLToPath(new URL("./worker-runtime.test.ts", import.meta.url));
    const source = (await readFile(new URL("./plugin-runtime-fixture.mjs", import.meta.url), "utf8"))
      .replace(
        "let workspaceWritable = false;",
        `let hostReadBlocked = false;\n    try { await readFile(${JSON.stringify(hostPath)}, "utf8"); } catch (error) { hostReadBlocked = error?.code === "ERR_ACCESS_DENIED"; }\n    let workspaceWritable = false;`,
      ).replace("packageReadable,\n        childProcessBlocked,", "packageReadable,\n        childProcessBlocked,\n        hostReadBlocked,");
    await writeFile(join(plugin.root, "index.mjs"), source);
    const result = await runPluginProcess({
      pluginRoot: plugin.root,
      entry: "index.mjs",
      request,
      outputSchema: { type: "object" },
      timeoutMs: 1_000,
    });
    expect(result.events[0]?.payload).toMatchObject({ hostReadBlocked: true });
  });

  it("returns a stable timeout when the plugin hangs", async () => {
    const plugin = await pluginFixture();
    await expect(runPluginProcess({
      pluginRoot: plugin.root,
      entry: "index.mjs",
      request: { ...request, input: { mode: "hang" } },
      outputSchema: {},
      timeoutMs: 100,
    })).rejects.toMatchObject({ code: "plugin_timeout" });
  });

  it("returns a structured waiting result with a recovery ticket", async () => {
    const plugin = await pluginFixture();

    await expect(runPluginProcess({
      pluginRoot: plugin.root,
      entry: "index.mjs",
      request: { ...request, input: { mode: "waiting" } },
      outputSchema: {},
      timeoutMs: 1_000,
    })).resolves.toMatchObject({
      result: {
        status: "waiting",
        output: expect.objectContaining({
          interrupted: true,
          source: "plugin-runtime-fixture",
          marker: "waiting",
        }),
        wait: {
          resumeToken: "resume-token-1234567890",
          reason: "human_review_required",
          wakeAt: "2099-08-24T08:01:00.000Z",
        },
      },
    });
  });

  it("delivers a restart handoff through initialize and execute", async () => {
    const plugin = await pluginFixture();
    const resume = {
      resumeToken: "resume-token-1234567890",
      reason: "human_review_required",
      wakeAt: "2026-08-24T08:01:00.000Z",
      state: { step: 3 },
    };

    await expect(runPluginProcess({
      pluginRoot: plugin.root,
      entry: "index.mjs",
      request: { ...request, input: { mode: "resume-probe" }, resume },
      outputSchema: {},
      timeoutMs: 1_000,
    })).resolves.toMatchObject({
      result: {
        status: "completed",
        output: {
          initializeResume: resume,
          executeResume: resume,
        },
      },
    });
  });

  it("cancels on abort and rejects invalid protocol or duplicate results", async () => {
    const plugin = await pluginFixture();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await expect(runPluginProcess({
      pluginRoot: plugin.root,
      entry: "index.mjs",
      request: { ...request, input: { mode: "hang" } },
      outputSchema: {},
      timeoutMs: 1_000,
      signal: controller.signal,
    })).rejects.toMatchObject({ code: "plugin_cancelled" });

    await expect(runPluginProcess({
      pluginRoot: plugin.root,
      entry: "index.mjs",
      request: { ...request, input: { mode: "invalid" } },
      outputSchema: {},
      timeoutMs: 1_000,
    })).rejects.toMatchObject({ code: "plugin_protocol_error" });
  });

  it("fails closed on an entry outside the plugin root and a crashed process", async () => {
    const plugin = await pluginFixture();
    await expect(runPluginProcess({ pluginRoot: plugin.root, entry: "../index.mjs", request, outputSchema: {}, timeoutMs: 1_000 }))
      .rejects.toMatchObject({ code: "plugin_entry_outside_root" });
    await expect(runPluginProcess({ pluginRoot: plugin.root, entry: "index.mjs", request: { ...request, input: { mode: "crash" } }, outputSchema: {}, timeoutMs: 1_000 }))
      .rejects.toMatchObject({ code: "plugin_process_crashed" });
  });

  it.each(["duplicate-same", "duplicate-different"])("rejects a second %s result", async (mode) => {
    const plugin = await pluginFixture();
    await expect(runPluginProcess({
      pluginRoot: plugin.root,
      entry: "index.mjs",
      request: { ...request, input: { mode } },
      outputSchema: {},
      timeoutMs: 1_000,
    })).rejects.toMatchObject({ code: "plugin_protocol_error" });
  });

  it("rejects a result whose output does not satisfy the node schema", async () => {
    const plugin = await pluginFixture();
    await expect(runPluginProcess({
      pluginRoot: plugin.root,
      entry: "index.mjs",
      request: { ...request, input: { mode: "invalid-output" } },
      outputSchema: { type: "object", required: ["startMs"], properties: { startMs: { type: "number" } } },
      timeoutMs: 1_000,
    })).rejects.toMatchObject({ code: "plugin_result_invalid" });
  });

  it("terminates a plugin that exceeds the protocol output limit without a newline", async () => {
    const plugin = await pluginFixture();
    await expect(runPluginProcess({
      pluginRoot: plugin.root,
      entry: "index.mjs",
      request: { ...request, input: { mode: "output-flood" } },
      outputSchema: {},
      timeoutMs: 1_000,
    })).rejects.toMatchObject({ code: "plugin_protocol_error" });
  });
});
