import { describe, expect, it } from "vitest";

import {
  MANAGEMENT_CONSOLE_NAV_GROUPS,
  MANAGEMENT_CONSOLE_PAGES,
  matchManagementConsolePage,
  renderManagementConsole,
  type ManagementConsoleInput,
} from "./management-console";

/**
 * 信息架构契约（2026-11-30 收敛）。
 *
 * 三个安装入口（平台 Pack、npm 插件、npm 工具链）原本是三页两套目录，用户不知道装哪儿；
 * 日志清理在运行时接入前长期独占一个导航项；安装引导只有八步状态位的只读壳。
 * 本次把执行环境相关收敛成一页、日志清理并入日志中心、安装引导降级为总览区块，
 * 并补一页「执行队列」——新执行主线（attempt 认领）在控制台此前完全不可见。
 */

const BASE: ManagementConsoleInput = {
  page: "overview",
  authenticated: true,
  companyRef: "company-fixture",
  haGroupRef: "a".repeat(32),
  role: "leader",
  publicEndpoint: "https://gateway.example.cn",
};

const CONSOLIDATED: readonly string[] = [
  "overview",
  "executions",
  "workers",
  "mounts",
  "logs",
  "packages",
  "environments",
  "versions",
  "storage",
  "credentials",
  "model-sites",
];

describe("management console information architecture", () => {
  it("exposes the consolidated page set instead of the pre-convergence set", () => {
    expect(MANAGEMENT_CONSOLE_PAGES.map((page) => page.id)).toEqual([...CONSOLIDATED]);
    for (const removed of ["log-cleanup", "packs", "plugins", "toolchains", "install"]) {
      expect(MANAGEMENT_CONSOLE_PAGES.map((page) => page.id)).not.toContain(removed);
    }
  });

  it("keeps navigation groups and page ids in sync", () => {
    const grouped = MANAGEMENT_CONSOLE_NAV_GROUPS.flatMap((group) => group.pages);
    expect([...grouped].sort()).toEqual([...CONSOLIDATED].sort());
    expect(new Set(grouped).size).toBe(grouped.length);
    expect(MANAGEMENT_CONSOLE_NAV_GROUPS.map((group) => group.label)).toEqual([
      "运行",
      "存储与日志",
      "执行环境",
      "设置",
    ]);
  });

  it("gives every page a distinct path under /management", () => {
    const paths = MANAGEMENT_CONSOLE_PAGES.map((page) => page.path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths).toContain("/management");
    for (const path of paths) expect(path.startsWith("/management")).toBe(true);
  });

  it("folds log cleanup into one page and keeps old URLs reachable", () => {
    expect(matchManagementConsolePage("/management/log-cleanup", "text/html")).toBe("logs");
    expect(matchManagementConsolePage("/management/packs", "text/html")).toBe("packages");
    expect(matchManagementConsolePage("/management/plugins", "text/html")).toBe("packages");
    expect(matchManagementConsolePage("/management/toolchains", "text/html")).toBe("packages");
    expect(matchManagementConsolePage("/management/install", "text/html")).toBe("overview");
  });

  it("renders one highlighted navigation entry for every page", () => {
    for (const page of MANAGEMENT_CONSOLE_PAGES) {
      const html = renderManagementConsole({ ...BASE, page: page.id });
      expect(html).toContain(`<h1>${page.label}</h1>`);
      expect(html).toContain(`data-page="${page.id}" class="active" aria-current="page"`);
      expect(html.match(/aria-current="page"/gu) ?? []).toHaveLength(1);
    }
  });

  it("keeps every consolidated capability reachable from the packages page", () => {
    const html = renderManagementConsole({ ...BASE, page: "packages" });
    // 平台 Pack 安装（需插件包版本 ID）、npm 插件安装、工具链安装三入口都还在。
    expect(html).toContain("pack-version-id");
    expect(html).toContain("/management/plugins");
    expect(html).toContain("toolchain-form");
  });

  it("surfaces the execution attempt queue with all three states", () => {
    const empty = renderManagementConsole({ ...BASE, page: "executions", executions: [] });
    expect(empty).toContain("执行队列");
    expect(empty).toContain("空态");

    const populated = renderManagementConsole({
      ...BASE,
      page: "executions",
      executions: [{
        attemptId: "a".repeat(32),
        requestId: "b".repeat(32),
        taskShortId: "HT100211",
        projectSlug: "humanthread",
        state: "running",
        leaseGeneration: 3,
        leaseOwner: "gateway:fixture",
        startedAt: "2026-11-30T08:00:00.000Z",
        reason: null,
      }],
    });
    expect(populated).toContain("HT100211");
    expect(populated).toContain("租约代次");
    expect(populated).toContain("gateway:fixture");

    const failed = renderManagementConsole({
      ...BASE,
      page: "executions",
      executions: null,
    });
    expect(failed).toContain("读取失败");
  });
});
