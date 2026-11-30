import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import JSZip from "jszip";

import { testDigest, validPluginManifest } from "./test-fixture";
import { inspectPluginPackage, packPluginPackage } from "./package";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function createPluginDirectory() {
  const directory = await mkdtemp(join(tmpdir(), "htplugin-"));
  temporaryDirectories.push(directory);
  const schemaFiles: Record<string, string> = {
    "schemas/input.json": '{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object"}\n',
    "schemas/output.json": '{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object"}\n',
    "schemas/config.json": '{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object"}\n',
    "schemas/ui.json": '{"type":"object"}\n',
  };
  const manifest = validPluginManifest();
  manifest.nodes[0]!.inputSchema.digest = sha256(schemaFiles["schemas/input.json"]!);
  manifest.nodes[0]!.outputSchema.digest = sha256(schemaFiles["schemas/output.json"]!);
  manifest.nodes[0]!.configSchema.digest = sha256(schemaFiles["schemas/config.json"]!);
  manifest.nodes[0]!.uiSchema.digest = sha256(schemaFiles["schemas/ui.json"]!);
  const files: Record<string, string> = {
    "humanthread-plugin.json": `${JSON.stringify(manifest, null, 2)}\n`,
    "dist/index.js": "export async function execute() { return {}; }\n",
    ...schemaFiles,
    "LICENSE": "Apache License 2.0\n",
  };
  await Promise.all(Object.entries(files).map(async ([path, content]) => {
    const target = join(directory, path);
    await import("node:fs/promises").then(({ mkdir }) => mkdir(join(target, ".."), { recursive: true }));
    await writeFile(target, content);
  }));
  return directory;
}


type MutableManifest = Record<string, unknown> & {
  nodes: Array<Record<string, unknown>>;
  compatibleHumanThreadVersions: Record<string, unknown>;
};

async function updatePluginManifest(
  directory: string,
  transform: (manifest: MutableManifest) => void,
): Promise<void> {
  const path = join(directory, "humanthread-plugin.json");
  const manifest = JSON.parse(await readFile(path, "utf8")) as MutableManifest;
  transform(manifest);
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

function sha256(content: string): string {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

describe("offline plugin packages", () => {
  it("creates byte-identical archives from the same source regardless of source order", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const first = await createPluginDirectory();
    const second = await createPluginDirectory();
    const archiveDirectory = await mkdtemp(join(tmpdir(), "htplugin-archives-"));
    temporaryDirectories.push(archiveDirectory);
    const firstArchive = join(archiveDirectory, "first.htplugin");
    const secondArchive = join(archiveDirectory, "second.htplugin");

    vi.setSystemTime(new Date("2026-10-27T00:00:00.000Z"));
    const firstResult = await packPluginPackage({ directory: first, output: firstArchive });
    vi.setSystemTime(new Date("2026-10-27T00:01:00.000Z"));
    const secondResult = await packPluginPackage({ directory: second, output: secondArchive });

    expect(firstResult.digest).toBe(secondResult.digest);
    expect(await readFile(firstArchive)).toEqual(await readFile(secondArchive));
  });

  it("reports the exact archive byte size and SHA-256 for pack and inspect", async () => {
    const directory = await createPluginDirectory();
    const archiveDirectory = await mkdtemp(join(tmpdir(), "htplugin-archive-facts-"));
    temporaryDirectories.push(archiveDirectory);
    const archivePath = join(archiveDirectory, "plugin.htplugin");

    const packed = await packPluginPackage({ directory, output: archivePath });
    const inspected = await inspectPluginPackage(archivePath);
    const bytes = await readFile(archivePath);
    const expected = {
      byteSize: bytes.byteLength,
      sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    };

    expect(packed.archive).toEqual(expected);
    expect(inspected.archive).toEqual(expected);
    expect(expected.sha256).not.toBe(packed.digest);
  });

  it("rejects package entries that disappear after the manifest was validated", async () => {
    const directory = await createPluginDirectory();
    await rm(join(directory, "dist/index.js"));

    await expect(packPluginPackage({ directory, output: join(directory, "plugin.htplugin") }))
      .rejects.toMatchObject({ code: "missing_package_file" });
  });

  it("rejects a schema whose digest does not match the manifest", async () => {
    const directory = await createPluginDirectory();
    await writeFile(join(directory, "schemas/input.json"), '{"type":"string"}\n');

    await expect(packPluginPackage({ directory, output: join(directory, "plugin.htplugin") }))
      .rejects.toMatchObject({ code: "file_digest_mismatch" });
  });

  it("rejects a tampered archive before exposing its manifest", async () => {
    const directory = await createPluginDirectory();
    const archiveDirectory = await mkdtemp(join(tmpdir(), "htplugin-tampered-"));
    temporaryDirectories.push(archiveDirectory);
    const archive = join(archiveDirectory, "plugin.htplugin");
    await packPluginPackage({ directory, output: archive });

    const archiveContents = await JSZip.loadAsync(await readFile(archive));
    archiveContents.file("dist/index.js", "export async function execute() { throw new Error('tampered'); }\n");
    await writeFile(archive, await archiveContents.generateAsync({ type: "nodebuffer" }));

    await expect(inspectPluginPackage(archive)).rejects.toMatchObject({ code: "digest_mismatch" });
  });

  it("rejects a tampered checksum inventory", async () => {
    const directory = await createPluginDirectory();
    const archiveDirectory = await mkdtemp(join(tmpdir(), "htplugin-checksums-"));
    temporaryDirectories.push(archiveDirectory);
    const archivePath = join(archiveDirectory, "plugin.htplugin");
    await packPluginPackage({ directory, output: archivePath });

    const archive = await JSZip.loadAsync(await readFile(archivePath));
    archive.file(".htplugin/SHA256SUMS", `${"0".repeat(64)}  humanthread-plugin.json\n`);
    await writeFile(archivePath, await archive.generateAsync({ type: "nodebuffer", platform: "UNIX" }));

    await expect(inspectPluginPackage(archivePath)).rejects.toMatchObject({ code: "checksum_inventory_mismatch" });
  });

  it("preserves the detached signature, compatibility alias and package credential scopes", async () => {
    const directory = await createPluginDirectory();
    const signature = {
      algorithm: "ed25519" as const,
      keyId: "marketplace-2026",
      value: Buffer.alloc(64, 7).toString("base64"),
    };
    await updatePluginManifest(directory, (manifest) => {
      manifest.signature = signature;
      manifest.compatibility = { ...manifest.compatibleHumanThreadVersions };
      manifest.credentialScopes = [{ name: "GIT_TOKEN", purpose: "git" }];
    });
    const archiveDirectory = await mkdtemp(join(tmpdir(), "htplugin-signed-"));
    temporaryDirectories.push(archiveDirectory);
    const archivePath = join(archiveDirectory, "plugin.htplugin");

    const packed = await packPluginPackage({ directory, output: archivePath });
    expect(packed.signature).toEqual(signature);
    expect(packed.manifest.compatibility).toEqual(packed.manifest.compatibleHumanThreadVersions);
    expect(packed.manifest.credentialScopes).toEqual([{ name: "GIT_TOKEN", purpose: "git" }]);

    const inspected = await inspectPluginPackage(archivePath);
    expect(inspected.signature).toEqual(signature);
    expect(inspected.manifest.signature).toEqual(signature);
  });

  it("rejects a top-level digest that disagrees with integrity.digest", async () => {
    const directory = await createPluginDirectory();
    await updatePluginManifest(directory, (manifest) => {
      manifest.digest = testDigest("f");
    });
    await expect(packPluginPackage({ directory, output: join(directory, "plugin.htplugin") }))
      .rejects.toMatchObject({ code: "invalid_manifest" });
  });

  it("rejects node credential scopes that the package did not declare", async () => {
    const directory = await createPluginDirectory();
    await updatePluginManifest(directory, (manifest) => {
      manifest.credentialScopes = [{ name: "OTHER_TOKEN", purpose: "git" }];
      manifest.nodes[0]!.permissions = ["media.read", "media.write", "credential.use"];
      manifest.nodes[0]!.credentialScopes = [{ name: "GIT_TOKEN", purpose: "git" }];
    });
    await expect(packPluginPackage({ directory, output: join(directory, "plugin.htplugin") }))
      .rejects.toMatchObject({ code: "invalid_manifest" });
  });
});

describe("打包与解包必须口径一致（HT100207）", () => {
  it("刚打完的包能被 inspect 通过，不报 digest_mismatch", async () => {
    const { mkdtemp, cp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const { packPluginPackage, inspectPluginPackage } = await import("./package");

    const root = await mkdtemp(join(tmpdir(), "ht-pack-consistency-"));
    const source = fileURLToPath(new URL("../../../examples/plugins/remote-health", import.meta.url));
    const project = join(root, "project");
    await cp(source, project, { recursive: true });
    const archivePath = join(root, "out.htplugin");

    const packed = await packPluginPackage({ directory: project, output: archivePath });
    // 回归：此前 pack 用 JSON.stringify 回写 manifest，zod 重排字段顺序，
    // 导致归档内文本与计算摘要时用的文本不一致，inspect 必然失败。
    const inspected = await inspectPluginPackage(archivePath);
    expect(inspected.digest).toBe(packed.digest);
    expect(inspected.manifest.packageId).toBe(packed.manifest.packageId);
  });
});
