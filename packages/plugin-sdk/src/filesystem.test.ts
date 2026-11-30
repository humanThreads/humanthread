import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import JSZip from "jszip";

import { inspectPluginPackage, packPluginPackage } from "./package";
import { validPluginManifest } from "./test-fixture";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function createMinimalPlugin(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "htplugin-fs-"));
  temporaryDirectories.push(directory);
  const schemas: Record<string, string> = {
    "schemas/input.json": "{}\n",
    "schemas/output.json": "{}\n",
    "schemas/config.json": "{}\n",
    "schemas/ui.json": "{}\n",
  };
  const manifest = validPluginManifest();
  manifest.nodes[0]!.inputSchema.digest = digest(schemas["schemas/input.json"]!);
  manifest.nodes[0]!.outputSchema.digest = digest(schemas["schemas/output.json"]!);
  manifest.nodes[0]!.configSchema.digest = digest(schemas["schemas/config.json"]!);
  manifest.nodes[0]!.uiSchema.digest = digest(schemas["schemas/ui.json"]!);
  const files: Record<string, string> = {
    "humanthread-plugin.json": `${JSON.stringify(manifest, null, 2)}\n`,
    "dist/index.js": "export async function execute() {}\n",
    ...schemas,
    "LICENSE": "license\n",
  };
  for (const [path, content] of Object.entries(files)) {
    const target = join(directory, path);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, content);
  }
  return directory;
}

function digest(content: string): string {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

describe("plugin package filesystem safety", () => {
  it("rejects symbolic links inside the package", async () => {
    const directory = await createMinimalPlugin();
    await symlink("/etc/hosts", join(directory, "dist", "escape.js"));

    await expect(packPluginPackage({ directory, output: join(directory, "plugin.htplugin") }))
      .rejects.toMatchObject({ code: "symlink_not_allowed" });
  });

  it("rejects case-colliding paths in an archive", async () => {
    const directory = await createMinimalPlugin();
    const archivePath = join(directory, "plugin.htplugin");
    await packPluginPackage({ directory, output: archivePath });
    const archive = await JSZip.loadAsync(await readFile(archivePath));
    archive.file("README.md", "one\n");
    archive.file("Readme.md", "two\n");
    await writeFile(archivePath, await archive.generateAsync({ type: "nodebuffer" }));

    await expect(inspectPluginPackage(archivePath))
      .rejects.toMatchObject({ code: "case_collision" });
  });

  it("does not include a package created in the source directory", async () => {
    const directory = await createMinimalPlugin();
    const archive = join(directory, "plugin.htplugin");

    const first = await packPluginPackage({ directory, output: archive });
    const firstBytes = await readFile(archive);
    const second = await packPluginPackage({ directory, output: archive });

    expect(second.files).toEqual(first.files);
    expect(second.digest).toBe(first.digest);
    expect(await readFile(archive)).toEqual(firstBytes);
  });
});
