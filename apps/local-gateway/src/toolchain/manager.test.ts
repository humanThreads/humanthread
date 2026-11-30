import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { installNpmTool, listInstalledTools } from "./manager";

const roots: string[] = [];
async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), "humanthread-toolchain-"));
  roots.push(value);
  return value;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("installNpmTool", () => {
  it("installs an exact npm version into the shared toolchain layout", async () => {
    const base = await root();
    const commands: string[][] = [];
    const tool = await installNpmTool({
      name: "@openai/codex",
      version: "0.161.0",
      root: base,
      registry: "https://registry.npmjs.org/",
      run: async (args) => { commands.push([...args]); },
      now: () => new Date("2026-11-05T00:00:00.000Z"),
    });
    expect(commands[0]).toContain("@openai/codex@0.161.0");
    expect(commands[0]).toContain("--registry");
    expect(tool.binPath).toBe(join(base, "openai--codex", "0.161.0", "node_modules", ".bin", "codex"));
    await expect(readFile(join(base, "openai--codex", "0.161.0", "toolchain.json"), "utf8"))
      .resolves.toContain("\"version\": \"0.161.0\"");
    await expect(listInstalledTools(base)).resolves.toContainEqual(expect.objectContaining({ name: "@openai/codex", version: "0.161.0" }));
  });

  it("rejects invalid names, versions and registries", async () => {
    const base = await root();
    await expect(installNpmTool({ name: "../codex", version: "1.0.0", root: base, registry: "https://registry.npmjs.org/" }))
      .rejects.toThrow("toolchain_name_invalid");
    await expect(installNpmTool({ name: "codex", version: "latest", root: base, registry: "ftp://registry" }))
      .rejects.toThrow("toolchain_registry_invalid");
    await expect(installNpmTool({ name: "codex", version: "1.0.0", root: base, registry: "file:///tmp" }))
      .rejects.toThrow("toolchain_registry_invalid");
  });
});
