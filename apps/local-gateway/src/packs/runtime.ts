import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { parseManifestV2, type ManifestV2, type PackKind } from "./manifest";

export interface InstalledPack {
  readonly kind: PackKind;
  readonly name: string;
  readonly version: string;
  readonly entry: string;
  readonly digest: string;
  readonly installedPath: string;
  /** 本地清单展示不声称已完成平台信任根验签。 */
  readonly signatureVerified: false;
}

export interface InstalledPackScan {
  readonly packs: readonly InstalledPack[];
  readonly errors: readonly { readonly path: string; readonly code: string }[];
}

const KIND_DIRECTORIES: Readonly<Record<string, PackKind>> = {
  agents: "agent",
  envs: "env",
  plugins: "plugin",
};

/**
 * 只读扫描共享 PVC 上的 `/packs/<kind>/<name>/<version>/manifest.json`。
 * 安装/验签由平台包登记与后续安装链路负责；这里不访问网络、不修改文件。
 */
export async function scanInstalledPacks(root: string): Promise<InstalledPackScan> {
  const packs: InstalledPack[] = [];
  const errors: { path: string; code: string }[] = [];
  for (const [directory, kind] of Object.entries(KIND_DIRECTORIES)) {
    const kindRoot = join(root, directory);
    for (const name of await safeReadDir(kindRoot)) {
      for (const version of await safeReadDir(join(kindRoot, name))) {
        const installedPath = join(kindRoot, name, version);
        try {
          const manifest = JSON.parse(await readFile(join(installedPath, "manifest.json"), "utf8")) as unknown;
          const parsed: ManifestV2 = parseManifestV2(manifest);
          if (parsed.kind !== kind || parsed.name !== name || parsed.version !== version) {
            errors.push({ path: installedPath, code: "pack_runtime_manifest_mismatch" });
            continue;
          }
          packs.push({
            kind: parsed.kind,
            name: parsed.name,
            version: parsed.version,
            entry: parsed.entry,
            digest: parsed.digest,
            installedPath,
            signatureVerified: false,
          });
        } catch (error) {
          errors.push({ path: installedPath, code: errorCodeOf(error) ?? "pack_runtime_manifest_invalid" });
        }
      }
    }
  }
  packs.sort((left, right) =>
    left.kind.localeCompare(right.kind)
    || left.name.localeCompare(right.name)
    || left.version.localeCompare(right.version));
  return { packs, errors };
}

async function safeReadDir(path: string): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function errorCodeOf(error: unknown): string | null {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return null;
}
