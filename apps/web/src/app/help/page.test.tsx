import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import HelpPage from "./page";
import { HELP_MANUAL_COMPLETE } from "./help-manual";
import { WORKBENCH_NAV_ITEMS } from "../components/workbench-nav";
import { DEFAULT_SOURCE_REPOSITORY_URL } from "../components/public-home";

function renderHelp() {
  return renderToStaticMarkup(<HelpPage />);
}

describe("帮助中心", () => {
  it("按用户划分组织完整文档", () => {
    expect(HELP_MANUAL_COMPLETE.map((division) => division.id)).toEqual([
      "platform",
      "mcp",
      "cli",
      "project",
      "client",
      "worker",
      "closure",
      "contact",
    ]);
    expect(HELP_MANUAL_COMPLETE.map((division) => division.title)).toEqual([
      "平台（Web 工作台）",
      "MCP 接入",
      "ht 命令行",
      "项目",
      "客户端",
      "Linux Worker",
      "能力对照与闭环",
      "联系我们",
    ]);
  });

  it("文档最后提供微信群二维码与邮箱联系方式", () => {
    const markup = renderHelp();
    const contactIndex = markup.indexOf('id="contact"');
    const closureIndex = markup.indexOf('id="closure"');

    expect(closureIndex).toBeGreaterThan(-1);
    // 联系方式必须落在全部能力说明之后，作为文档的最后一节。
    expect(contactIndex).toBeGreaterThan(closureIndex);
    expect(markup).toContain('src="/media/contact/wechat-group.jpg"');
    expect(markup).toContain('alt="HumanThread 微信交流群二维码"');
    expect(markup).toContain('href="mailto:concats@humanthread.cn"');
    expect(markup).toContain("concats@humanthread.cn");
    expect(markup).toContain("微信群");
  });

  it("MCP 首次接入说明可直接完成 Codex Streamable HTTP 配置", () => {
    const mcp = HELP_MANUAL_COMPLETE.find((division) => division.id === "mcp");
    const text = JSON.stringify(mcp);

    expect(text).toContain("codex mcp add humanthread");
    expect(text).toContain("--url https://www.humanthread.cn/api/mcp");
    expect(text).toContain("--bearer-token-env-var HUMANTHREAD_MCP_TOKEN");
    expect(text).toContain("Authorization: Bearer");
    expect(text).toContain("重启");
    expect(text).toContain("list_spaces");
    expect(text).toContain("list_projects");
    expect(text).not.toContain("transport: http");
    expect(text).not.toContain("auth: bearer <你的凭据 Token>");
  });

  it("MCP 帮助明确能力边界和版本号规则", () => {
    const mcp = HELP_MANUAL_COMPLETE.find((division) => division.id === "mcp");
    const text = JSON.stringify(mcp);

    expect(text).toContain("查看空间");
    expect(text).not.toContain("读写空间");
    expect(text).toContain("创建项目、创建任务和创建文档通常不需要 `expectedVersion`");
    expect(text).toContain("`assign_task_branch` 仅在开发模式部署中可用");
    expect(text).toContain("加密信封");
    expect(text).toContain("必须回到 Web 工作台");
    expect(text).toContain("Loop 定义、版本、发布与绑定");
    expect(text).toContain("项目定时任务");
    expect(text).toContain("通知、审批、报表和模板");
    expect(text).toContain("start_task_loop");
    expect(text).toContain("同一 `commandId` 重放返回原 Run");
  });

  it("逐菜单说明覆盖工作台全部菜单", () => {
    const menus = HELP_MANUAL_COMPLETE
      .flatMap((division) => division.sections)
      .flatMap((section) => section.blocks)
      .filter((block) => block.kind === "menu");

    for (const navItem of WORKBENCH_NAV_ITEMS) {
      expect(menus.map((menu) => menu.title)).toContain(navItem.compactLabel);
    }
  });

  it("设置帮助不再引导个人或公司自助部署旧 Worker", () => {
    const settings = HELP_MANUAL_COMPLETE
      .flatMap((division) => division.sections)
      .flatMap((section) => section.blocks)
      .filter((block) => block.kind === "menu" && block.title === "设置");
    const text = JSON.stringify(settings);

    expect(text).toContain("执行网关");
    expect(text).toContain("Worker 镜像目录");
    expect(text).not.toContain("设置 → Linux Worker");
    expect(text).not.toContain("公司 Worker 镜像");
  });

  it("运维样例不再把个人设置或项目设置作为 Worker 部署入口", () => {
    const text = JSON.stringify(HELP_MANUAL_COMPLETE);

    expect(text).toContain("公司管理 → 执行网关");
    expect(text).toContain("平台设置 → Worker 镜像目录");
    expect(text).not.toContain("设置 → Linux Worker");
    expect(text).not.toContain("项目设置各分页，确认环境变量、仓库分支、Worker 池、Loop 绑定都可编辑");
  });

  it("每个菜单都写清作用、功能和不适用场景", () => {
    const menus = HELP_MANUAL_COMPLETE
      .flatMap((division) => division.sections)
      .flatMap((section) => section.blocks)
      .filter((block) => block.kind === "menu");

    expect(menus.length).toBeGreaterThanOrEqual(13);
    for (const menu of menus) {
      const text = JSON.stringify(menu.blocks);
      expect(text, `${menu.title} 缺少作用说明`).toContain("作用");
      expect(text, `${menu.title} 缺少不适用场景`).toContain("不该用它的场景");
    }
  });

  it("渲染样例的搜索、目录与文档结构", () => {
    const markup = renderHelp();
    expect(markup).toContain("ht-help");
    expect(markup).toContain("帮助中心");
    expect(markup).toContain('type="search"');
    expect(markup).toContain('aria-label="搜索帮助文档"');
    expect(markup).toContain('aria-label="文档目录"');
    expect(markup).toContain("glass-panel");
    // The reviewed workbench pages keep a flat paper field: no backdrop video
    // or grid layer is rendered behind the glass panels.
    expect(markup).not.toContain("page-backdrop");
    expect(markup).not.toContain("/media/thread-process.mp4");
  });

  it("渲染全部划分锚点与菜单锚点", () => {
    const markup = renderHelp();
    for (const division of HELP_MANUAL_COMPLETE) {
      expect(markup).toContain(`id="${division.id}"`);
    }
    for (const menu of ["menu-workbench", "menu-tasks", "menu-settings", "menu-live-sessions", "menu-loop-runs"]) {
      expect(markup).toContain(`id="${menu}"`);
    }
  });

  it("渲染闭环对照表与 GitHub 入口", () => {
    const markup = renderHelp();
    expect(markup).toContain("help-closure");
    expect(markup).toContain("文档划分");
    expect(markup).toContain(`href="${DEFAULT_SOURCE_REPOSITORY_URL}"`);
    expect(markup).toContain('href="/login?redirectTo=%2Fdashboard"');
    expect(markup).toContain('href="/"');
  });
});
