import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { scanInstalledPacks } from "./runtime";

const roots: string[] = [];

async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "humanthread-packs-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function manifest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 2,
    kind: "agent",
    name: "codex",
    version: "0.160.0",
    entry: "bin/codex",
    compat: { baseImage: ">=1.8.0 <2.0", contract: 1 },
    digest: `sha256:${"a".repeat(64)}`,
    signature: { keyId: "platform-2026", sig: "c2ln" },
    ...overrides,
  };
}

describe("scanInstalledPacks", () => {
  it("returns an empty inventory for a missing packs root", async () => {
    await expect(scanInstalledPacks(join(await fixtureRoot(), "absent"))).resolves.toEqual({ packs: [], errors: [] });
  });

  it("lists installed agent, env, and plugin packs in deterministic order", async () => {
    const root = await fixtureRoot();
    for (const [directory, kind, name] of [["agents", "agent", "codex"], ["envs", "env", "node22"], ["plugins", "plugin", "git-tools"]] as const) {
      const target = join(root, directory, name, "1.0.0");
      await mkdir(target, { recursive: true });
      await writeFile(join(target, "manifest.json"), JSON.stringify(manifest({ kind, name, version: "1.0.0" })));
    }
    const scan = await scanInstalledPacks(root);
    expect(scan.errors).toEqual([]);
    expect(scan.packs.map((pack) => `${pack.kind}:${pack.name}@${pack.version}`)).toEqual([
      "agent:codex@1.0.0",
      "env:node22@1.0.0",
      "plugin:git-tools@1.0.0",
    ]);
    expect(scan.packs[0]?.signatureVerified).toBe(false);
  });

  it("reports invalid manifests without failing the whole scan", async () => {
    const root = await fixtureRoot();
    const target = join(root, "agents", "codex", "1.0.0");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "manifest.json"), JSON.stringify({ schemaVersion: 2 }));
    const scan = await scanInstalledPacks(root);
    expect(scan.packs).toEqual([]);
    expect(scan.errors).toHaveLength(1);
    expect(scan.errors[0]?.code).toMatch(/^pack_manifest_/u);
  });

  it("rejects manifests whose directory path disagrees with the manifest", async () => {
    const root = await fixtureRoot();
    const target = join(root, "agents", "codex", "1.0.0");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "manifest.json"), JSON.stringify(manifest({ name: "other-agent" })));
    const scan = await scanInstalledPacks(root);
    expect(scan.packs).toEqual([]);
    expect(scan.errors[0]?.code).toBe("pack_runtime_manifest_mismatch");
  });
});
