import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

const repositoryRoot = join(process.cwd(), "../..");
const documentationFiles = [
  "docs/guides/plugin-development.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
];

describe("open-source plugin documentation contract", () => {
  it("documents the complete offline developer entry path", async () => {
    const guide = await readFile(join(repositoryRoot, documentationFiles[0]!), "utf8");

    for (const command of ["init", "validate", "pack", "inspect"]) {
      expect(guide).toContain(`ht-plugin ${command}`);
    }
    expect(guide).toContain("M1");
    expect(guide).toContain("不得包含平台 Token");
  });

  it("states the contribution license and focused-change requirements", async () => {
    const contributing = await readFile(join(repositoryRoot, documentationFiles[1]!), "utf8");

    expect(contributing).toContain("CLA");
    expect(contributing).toContain("AGPL-3.0");
    expect(contributing).toContain("失败测试");
    expect(contributing).toContain("小步提交");
  });

  it("provides a private vulnerability reporting path without promising a fix SLA", async () => {
    const security = await readFile(join(repositoryRoot, documentationFiles[2]!), "utf8");

    expect(security).toContain("caoty@luckydcms.com");
    expect(security).toContain("48 小时");
    expect(security).toContain("不构成");
    expect(security).toContain("凭据");
  });

  it("publishes only the SDK runtime and public schema", async () => {
    const { stdout } = await execFileAsync("npm", ["pack", "--dry-run", "--json"], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    const packs = JSON.parse(stdout) as Array<{ files: Array<{ path: string }> }>;
    expect(packs).toHaveLength(1);
    const pack = packs[0]!;
    const paths = pack.files.map((file) => file.path);

    expect(paths).toContain("dist/index.js");
    expect(paths).toContain("schema/humanthread-plugin.schema.json");
    expect(paths.some((path) => /(?:\.test|test-fixture)\.(?:js|d\.ts)$/u.test(path))).toBe(false);
  });
});
