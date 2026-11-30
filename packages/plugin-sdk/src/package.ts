import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

import JSZip from "jszip";

import {
  pluginManifestSchema,
  type PluginManifest,
} from "./manifest";
import { withPackageIntegrity } from "./manifest";

const MANIFEST_PATH = "humanthread-plugin.json";
const ARCHIVE_MANIFEST_PATH = ".htplugin/manifest.json";
const ARCHIVE_CHECKSUM_PATH = ".htplugin/SHA256SUMS";
const ARCHIVE_FORMAT_VERSION = 1 as const;
const ARCHIVE_ENTRY_TIMESTAMP = new Date("1980-01-01T00:00:00.000Z");
const MAX_PACKAGE_FILES = 2_000;
const MAX_PACKAGE_BYTES = 256 * 1024 * 1024;

export class PluginPackageError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "PluginPackageError";
  }
}

export type PackPluginPackageInput = {
  directory: string;
  output: string;
};

export type PluginPackageResult = {
  digest: string;
  manifest: PluginManifest;
  files: string[];
  archive: {
    byteSize: number;
    sha256: string;
  };
  /** 清单声明的 detached 签名（不参与包内容摘要）。 */
  signature?: {
    algorithm: "ed25519";
    keyId: string;
    value: string;
  };
};

type CollectedFile = {
  path: string;
  content: Buffer;
  digest: string;
};

export async function packPluginPackage(input: PackPluginPackageInput): Promise<PluginPackageResult> {
  const root = resolve(input.directory);
  const output = resolve(input.output);
  await mkdir(dirname(output), { recursive: true });
  const manifestBytes = await readFile(join(root, MANIFEST_PATH)).catch(() => {
    throw new PluginPackageError("missing_manifest", "Plugin package has no manifest");
  });
  let manifest = parseManifest(manifestBytes);
  const paths = await collectPackageFiles(root, output);
  const files = await Promise.all(paths.map(async (path) => {
    const content = await readFile(join(root, ...path.split("/"))).catch(() => {
      throw new PluginPackageError("missing_package_file", `Package file is missing: ${path}`);
    });
    return { path, content, digest: sha256(content) };
  }));

  validateManifestReferences(manifest, files.map((file) => file.path));
  validateSchemaIntegrity(manifest, files);

  const manifestFile = files.find((file) => file.path === MANIFEST_PATH);
  if (!manifestFile) throw new PluginPackageError("missing_manifest", "Plugin package has no manifest");
  const integrityPlaceholder = /("integrity"\s*:\s*\{[\s\S]*?"digest"\s*:\s*)"sha256:[a-f0-9]{64}"/u;
  const unsignedContentDigest = contentDigest(files.map((file) => (
    file.path === MANIFEST_PATH
      ? { ...file, content: Buffer.from(file.content.toString("utf8").replace(integrityPlaceholder, "$1\"sha256:__PACKAGE_DIGEST__\"")) }
      : file
  )));
  // 关键：只能用文本替换回写 digest，不能 JSON.stringify 重新序列化。
  // zod 的 parse 会按 schema 声明顺序重排字段，导致归档内 manifest 的文本
  // 与打包时计算摘要所用的（归一化后）文本不一致，inspect 必然 digest_mismatch。
  const writtenManifestText = manifestFile.content.toString("utf8").replace(
    integrityPlaceholder,
    `$1"${unsignedContentDigest}"`,
  );
  manifest = withPackageIntegrity(manifest, unsignedContentDigest);
  manifestFile.content = Buffer.from(writtenManifestText);
  manifestFile.digest = sha256(manifestFile.content);
  const finalDigest = unsignedContentDigest;

  const archive = new JSZip();
  for (const file of files) archive.file(file.path, file.content, { createFolders: false, date: ARCHIVE_ENTRY_TIMESTAMP });
  archive.file(ARCHIVE_MANIFEST_PATH, JSON.stringify({
    archiveFormatVersion: ARCHIVE_FORMAT_VERSION,
    digest: finalDigest,
  }), { createFolders: false, date: ARCHIVE_ENTRY_TIMESTAMP });
  archive.file(ARCHIVE_CHECKSUM_PATH, checksumFile(files), { createFolders: false, date: ARCHIVE_ENTRY_TIMESTAMP });
  const bytes = await archive.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 9 },
    platform: "UNIX",
  });
  await writeFile(output, bytes);

  return {
    digest: finalDigest,
    manifest,
    files: files.map((file) => file.path),
    archive: { byteSize: bytes.byteLength, sha256: sha256(bytes) },
    ...(manifest.signature !== undefined ? { signature: manifest.signature } : {}),
  };
}

export async function inspectPluginPackage(archivePath: string): Promise<PluginPackageResult> {
  const bytes = await readFile(archivePath).catch(() => {
    throw new PluginPackageError("invalid_archive", "Plugin archive cannot be read");
  });
  const archive = await JSZip.loadAsync(bytes).catch(() => {
    throw new PluginPackageError("invalid_archive", "Plugin archive is corrupt or is not a ZIP archive");
  });

  const entries = Object.values(archive.files);
  if (entries.length > MAX_PACKAGE_FILES + 2) {
    throw new PluginPackageError("archive_limit_exceeded", "Plugin archive contains too many files");
  }
  for (const entry of entries) {
    if (entry.dir) continue;
    assertSafeArchivePath(entry.name);
    const uncompressed = Reflect.get(entry, "_data") as { uncompressedSize?: unknown } | undefined;
    if (typeof uncompressed?.uncompressedSize === "number" && uncompressed.uncompressedSize > MAX_PACKAGE_BYTES) {
      throw new PluginPackageError("archive_limit_exceeded", "Plugin archive exceeds the uncompressed size limit");
    }
  }
  assertCaseInsensitiveUnique(entries.filter((entry) => !entry.dir).map((entry) => entry.name));

  const metadata = await readArchiveJson(archive, ARCHIVE_MANIFEST_PATH);
  if (!isRecord(metadata) || metadata.archiveFormatVersion !== ARCHIVE_FORMAT_VERSION || typeof metadata.digest !== "string") {
    throw new PluginPackageError("invalid_archive", "Plugin archive metadata is invalid");
  }
  if (!/^sha256:[a-f0-9]{64}$/u.test(metadata.digest)) {
    throw new PluginPackageError("invalid_archive", "Plugin archive digest is invalid");
  }

  const files: CollectedFile[] = [];
  for (const entry of entries) {
    if (entry.dir) continue;
    if (entry.name === ARCHIVE_MANIFEST_PATH) continue;
    if (entry.name === ARCHIVE_CHECKSUM_PATH) {
      const checksumContent = await entry.async("nodebuffer");
      files.push({ path: entry.name, content: checksumContent, digest: sha256(checksumContent) });
      continue;
    }
    if (entry.name !== MANIFEST_PATH && entry.name.startsWith(".htplugin/")) {
      throw new PluginPackageError("invalid_archive", "Unknown reserved archive metadata");
    }
    const content = await entry.async("nodebuffer");
    files.push({ path: entry.name, content, digest: sha256(content) });
  }
  files.sort((left, right) => left.path.localeCompare(right.path, "en-US"));
  if (files.reduce((total, file) => total + file.content.length, 0) > MAX_PACKAGE_BYTES) {
    throw new PluginPackageError("archive_limit_exceeded", "Plugin archive exceeds the uncompressed size limit");
  }

  const expectedDigest = metadata.digest;
  // 归档元数据（.htplugin/manifest.json 与 SHA256SUMS）不属于包内容，
  // 计算摘要时必须一并排除——否则 inspect 会与 pack 的口径不一致，
  // 表现为「刚打完包就 digest_mismatch」。
  const contentFiles = files.filter((file) => (
    file.path !== ARCHIVE_CHECKSUM_PATH && file.path !== ARCHIVE_MANIFEST_PATH
  ));
  if (unsignedContentDigest(contentFiles) !== expectedDigest) {
    throw new PluginPackageError("digest_mismatch", "Plugin archive content does not match its digest");
  }
  const checksumEntry = files.find((file) => file.path === ARCHIVE_CHECKSUM_PATH);
  if (!checksumEntry || checksumEntry.content.toString("utf8") !== checksumFile(contentFiles)) {
    throw new PluginPackageError("checksum_inventory_mismatch", "Plugin checksum inventory does not match archive content");
  }
  const manifestEntry = contentFiles.find((file) => file.path === MANIFEST_PATH);
  if (!manifestEntry) throw new PluginPackageError("missing_manifest", "Plugin archive has no manifest");
  const manifest = parseManifest(manifestEntry.content);
  validateManifestReferences(manifest, contentFiles.map((file) => file.path));
  validateSchemaIntegrity(manifest, contentFiles);
  validateManifestIntegrity(manifest, expectedDigest);

  return {
    digest: expectedDigest,
    manifest,
    files: contentFiles.map((file) => file.path),
    archive: { byteSize: bytes.byteLength, sha256: sha256(bytes) },
    ...(manifest.signature !== undefined ? { signature: manifest.signature } : {}),
  };
}

async function collectPackageFiles(root: string, output: string): Promise<string[]> {
  const paths: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new PluginPackageError("symlink_not_allowed", "Plugin packages cannot contain symbolic links");
      if (entry.isDirectory()) {
        await visit(absolute);
        continue;
      }
      if (!entry.isFile()) throw new PluginPackageError("unsupported_package_entry", "Package contains a non-regular file");
      if (absolute === output) continue;
      const relative = absolute.slice(root.length + 1).split(sep).join("/");
      assertSafeArchivePath(relative);
      paths.push(relative);
      if (paths.length > MAX_PACKAGE_FILES) {
        throw new PluginPackageError("package_limit_exceeded", "Plugin package contains too many files");
      }
    }
  };
  await visit(root);
  paths.sort((left, right) => left.localeCompare(right, "en-US"));
  assertCaseInsensitiveUnique(paths);
  if (!paths.includes(MANIFEST_PATH)) throw new PluginPackageError("missing_manifest", "Plugin package has no manifest");
  const sizes = await Promise.all(paths.map(async (path) => (await stat(join(root, ...path.split("/")))).size));
  if (sizes.reduce((total, size) => total + size, 0) > MAX_PACKAGE_BYTES) {
    throw new PluginPackageError("package_limit_exceeded", "Plugin package exceeds the size limit");
  }
  return paths;
}

function validateManifestReferences(manifest: PluginManifest, files: string[]): void {
  const available = new Set(files);
  const required = [
    manifest.runtime.entry,
    manifest.license.licenseFile,
    manifest.integrity.signature,
    ...manifest.nodes.flatMap((node) => [node.inputSchema.path, node.outputSchema.path, node.configSchema.path, node.uiSchema.path]),
  ].filter((path): path is string => path !== undefined);
  for (const path of required) {
    if (!available.has(path)) throw new PluginPackageError("missing_package_file", `Manifest references a missing file: ${path}`);
  }
}

function validateManifestIntegrity(manifest: PluginManifest, digest: string): void {
  if (manifest.integrity.digest !== digest) {
    throw new PluginPackageError("digest_mismatch", "Manifest integrity digest does not match package content");
  }
}

function validateSchemaIntegrity(manifest: PluginManifest, files: CollectedFile[]): void {
  const byPath = new Map(files.map((file) => [file.path, file.digest]));
  const schemas = manifest.nodes.flatMap((node) => [node.inputSchema, node.outputSchema, node.configSchema, node.uiSchema]);
  for (const schema of schemas) {
    if (byPath.get(schema.path) !== schema.digest) {
      throw new PluginPackageError("file_digest_mismatch", `File digest does not match manifest: ${schema.path}`);
    }
  }
}

function assertSafeArchivePath(path: string): void {
  if (
    !path
    || path.startsWith("/")
    || path.includes("\\")
    || /^[a-z]:/iu.test(path)
    || /[\0-\x1f\x7f]/u.test(path)
    || path.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new PluginPackageError("unsafe_package_path", "Plugin package contains an unsafe path");
  }
}

function assertCaseInsensitiveUnique(paths: string[]): void {
  const seen = new Set<string>();
  for (const path of paths) {
    const normalized = path.toLowerCase();
    if (seen.has(normalized)) throw new PluginPackageError("case_collision", "Plugin package contains paths that differ only by case");
    seen.add(normalized);
  }
}

function contentDigest(files: CollectedFile[]): string {
  const hash = createHash("sha256");
  hash.update(`humanthread-plugin-content-v${ARCHIVE_FORMAT_VERSION}\0`);
  for (const file of [...files].sort((left, right) => left.path.localeCompare(right.path, "en-US"))) {
    hash.update(`file\0${file.path}\0${file.content.length}\0`);
    hash.update(file.content);
    hash.update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
}

function unsignedContentDigest(files: CollectedFile[]): string {
  return contentDigest(files.map((file) => {
    if (file.path !== MANIFEST_PATH) return file;
    const text = file.content.toString("utf8");
    return {
      ...file,
      content: Buffer.from(text.replace(
        /("integrity"\s*:\s*\{[\s\S]*?"digest"\s*:\s*)"sha256:[a-f0-9]{64}"/u,
        "$1\"sha256:__PACKAGE_DIGEST__\"",
      )),
    };
  }));
}

function checksumFile(files: CollectedFile[]): string {
  return `${[...files].sort((left, right) => left.path.localeCompare(right.path, "en-US")).map((file) => `${file.digest.slice(7)}  ${file.path}`).join("\n")}\n`;
}

function sha256(content: Buffer): string {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

async function readJson(path: string): Promise<unknown> {
  const text = await readFile(path, "utf8").catch(() => {
    throw new PluginPackageError("missing_manifest", "Plugin package has no readable manifest");
  });
  try {
    return JSON.parse(text);
  } catch {
    throw new PluginPackageError("invalid_manifest_json", "Plugin manifest is not valid JSON");
  }
}

export function parseManifest(content: Buffer): PluginManifest {
  try {
    return pluginManifestSchema.parse(JSON.parse(content.toString("utf8")));
  } catch {
    throw new PluginPackageError("invalid_manifest", "Plugin manifest is invalid");
  }
}

async function readArchiveJson(archive: JSZip, path: string): Promise<unknown> {
  const entry = archive.file(path);
  if (!entry) throw new PluginPackageError("invalid_archive", "Plugin archive metadata is missing");
  try {
    return JSON.parse(await entry.async("string"));
  } catch {
    throw new PluginPackageError("invalid_archive", "Plugin archive metadata is invalid");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
