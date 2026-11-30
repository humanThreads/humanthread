import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";
import { packPluginPackage } from "@humanthread/plugin-sdk";

import { extractPluginArchive, removePluginPackage, runPluginProcess } from "./plugin-runtime";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(removePluginPackage));
});

async function packedVideoTrim() {
  const root = await mkdtemp(join(tmpdir(), "humanthread-video-trim-e2e-"));
  temporaryDirectories.push(root);
  const source = fileURLToPath(new URL("../../../../examples/plugins/video-trim", import.meta.url));
  const project = join(root, "source");
  await cp(source, project, { recursive: true });
  await mkdir(join(project, "dist"), { recursive: true });
  await cp(join(project, "src/index.js"), join(project, "dist/index.js"));
  const archivePath = join(root, "video-trim.htplugin");
  const packed = await packPluginPackage({ directory: project, output: archivePath });
  const packageRoot = join(root, "package");
  await mkdir(packageRoot);
  await cp(project, packageRoot, { recursive: true });
  return { archivePath, packed, packageRoot };
}

describe("video-trim plugin package end to end", () => {
  it("executes the packed example through the isolated Worker process protocol", async () => {
    const { packed, packageRoot } = await packedVideoTrim();
    const node = packed.manifest.nodes[0];
    if (!node) throw new Error("Video trim has no worker node");
    const result = await runPluginProcess({
      pluginRoot: packageRoot,
      entry: packed.manifest.runtime.entry,
      request: {
        protocolVersion: 1,
        requestId: "request-video-trim",
        attemptId: "attempt-video-trim",
        deadlineAt: new Date(Date.now() + 5_000).toISOString(),
        traceId: "trace-video-trim",
        packageId: packed.manifest.packageId,
        version: packed.manifest.version,
        digest: packed.digest,
        nodeType: node.nodeType,
        projectGrantId: "b".repeat(32),
        input: { asset: "asset_1", durationMs: 5_000 },
        config: { startMs: 1_000, endMs: 4_000 },
      },
      outputSchema: JSON.parse(await readFile(join(packageRoot, ...node.outputSchema.path.split("/")), "utf8")),
      timeoutMs: 1_000,
    });

    expect(result.result).toEqual({
      status: "completed",
      outcome: "success",
      output: { asset: "asset_1", startMs: 1_000, endMs: 4_000, durationMs: 3_000 },
    });
  });

  it("rejects a tampered archive before the plugin process starts", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-video-trim-tamper-"));
    temporaryDirectories.push(root);
    const { archivePath, packed } = await packedVideoTrim();
    const tampered = Buffer.from(await readFile(archivePath));
    const tamperedPath = join(root, "tampered.htplugin");
    const lastByte = tampered.byteLength - 1;
    tampered[lastByte] = (tampered[lastByte] ?? 0) ^ 0xff;
    await writeFile(tamperedPath, tampered);
    const expected = createHash("sha256").update(tampered).digest("hex");

    expect(expected).not.toBe(packed.archive.sha256.slice("sha256:".length));
    await expect(extractPluginArchive({
      archivePath: tamperedPath,
      destination: join(root, "package"),
      expectedArchiveSha256: packed.archive.sha256.slice("sha256:".length),
    })).rejects.toMatchObject({ code: "plugin_archive_mismatch" });
  });
});
