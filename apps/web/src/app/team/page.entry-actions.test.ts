import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const page = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");

describe("团队一级入口接入可发现的新建与加 AI 员工指引", () => {
  it("页面按可管理项目计算新建目标，并把行动指引传给导航", () => {
    expect(page).toContain("resolveSpaceTeamPermission");
    expect(page).toContain("smartTeamSpaceService.cards");
    expect(page).toContain("describeSmartTeamActions");
    expect(page).toContain("actions={actions}");
  });

  it("不再只把 projects 与 teams 直接交给导航", () => {
    expect(page).not.toContain("<TeamSmartTeamNavigation projects={projects} teams={teams} />");
  });
});
