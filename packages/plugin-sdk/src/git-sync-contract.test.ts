import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

describe("repository delivery synchronization contract", () => {
  it("requires remote verification after every integration push", async () => {
    const agents = await readFile(join(process.cwd(), "../../AGENTS.md"), "utf8");
    const packageJson = JSON.parse(await readFile(join(process.cwd(), "../../package.json"), "utf8"));

    expect(agents).toMatch(/提交后必须立即.*远端分支 SHA.*/);
    expect(agents).toContain("禁止只以本地提交成功代替同步完成");
    expect(agents).toContain("pnpm git:verify-sync");
    expect(packageJson.scripts["git:verify-sync"]).toBe("node scripts/verify-git-sync.mjs");
  });
});
