// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { DashboardWorkbench } from "./dashboard-workbench";

afterEach(cleanup);

describe("DashboardWorkbench 团队工作台", () => {
  it("首页当前焦点直接展示专业角色与职责", () => {
    render(<DashboardWorkbench
      focus={null}
      queue={[]}
      loops={[]}
      projects={[]}
      teams={[{ id: "t1", name: "内容营销团队", projectId: "p1", projectName: "humanthread", publishedVersion: 2, roles: [
        { key: "planner", name: "策划", kind: "agent", duties: ["选题与角度评估"] },
        { key: "writer", name: "撰稿", kind: "agent", duties: ["编写提纲或脚本", "完成正文与引用"] },
      ] }]}
      resources={[]}
      signals={[]}
      sessions={[]}
    />);
    expect(screen.getByRole("heading", { name: "团队工作台" })).toBeTruthy();
    expect(screen.getByText("专业角色与职责")).toBeTruthy();
    expect(screen.getAllByText("内容营销团队").length).toBeGreaterThan(0);
    expect(screen.getAllByText("策划").length).toBeGreaterThan(0);
    expect(screen.getByText("选题与角度评估")).toBeTruthy();
    expect(screen.getByText(/完成正文与引用/u)).toBeTruthy();
  });
});
