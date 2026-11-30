import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  private?: boolean;
  publishConfig?: unknown;
  scripts?: Record<string, string>;
};
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

describe("ht CLI 退役边界", () => {
  it("包保持私有且没有 npm 发布配置/发布脚本", () => {
    expect(packageJson.private).toBe(true);
    expect(packageJson.publishConfig).toBeUndefined();
    const publishScripts = Object.keys(packageJson.scripts ?? {}).filter((name) => /publish/u.test(name));
    expect(publishScripts).toEqual([]);
  });

  it("README 不再提供全局 npm 安装入口，并指向内部 Worker/源码构建", () => {
    expect(readme).not.toContain("npm install --global @humanthread/ht-cli");
    expect(readme).not.toContain("npm i -g @humanthread/ht-cli");
    expect(readme).toMatch(/内部|镜像|Worker/u);
    expect(readme).toMatch(/源码|仓库内构建|pnpm/u);
  });
});
