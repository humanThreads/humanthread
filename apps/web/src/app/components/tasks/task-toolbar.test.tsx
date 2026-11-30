// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CascadingTaskFilter } from "./task-toolbar";

afterEach(cleanup);

const groups = [
  { key: "project" as const, label: "项目", name: "project", options: [{ value: "p1", label: "humanthread" }, { value: "p2", label: "seedsea" }], selected: [] },
  { key: "status" as const, label: "状态", name: "status", options: [{ value: "in_progress", label: "进行中" }, { value: "todo", label: "待办" }], selected: [] },
];

describe("筛选弹窗交互", () => {
  it("分类切换用 state，不触发表单提交（避免弹窗一闪而过）", () => {
    const submit = vi.fn();
    render(<form onSubmit={submit}><CascadingTaskFilter groups={groups} initialGroup="project" /></form>);
    fireEvent.click(screen.getByRole("tab", { name: /状态/ }));
    // 切分类不应提交表单。
    expect(submit).not.toHaveBeenCalled();
    // 切到状态后能看到状态选项。
    expect(screen.getByText("进行中")).not.toBeNull();
  });

  it("勾选筛选项不立即提交表单（否则页面重载、弹窗消失）", () => {
    const submit = vi.fn();
    render(<form onSubmit={submit}><CascadingTaskFilter groups={groups} initialGroup="project" /></form>);
    const checkbox = screen.getAllByRole("checkbox")[0]!;
    fireEvent.click(checkbox);
    expect(submit).not.toHaveBeenCalled();
  });

  it("多个分类的筛选条件可以同时存在", () => {
    const multi = [
      { ...groups[0]!, selected: ["p1"] },
      { ...groups[1]!, selected: ["in_progress"] },
    ];
    render(<form><CascadingTaskFilter groups={multi} initialGroup="project" /></form>);
    // 顶部按钮显示总数 2，说明两个分类的选择都被保留。
    expect(screen.getByText(/筛选（2）/u)).not.toBeNull();
  });
});

describe("不允许任何自动提交（会打断输入与弹窗）", () => {
  it("工具栏源码里不得存在 requestSubmit 自动提交", async () => {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const source = await fs.readFile(path.join(process.cwd(), "src/app/components/tasks/task-toolbar.tsx"), "utf8");
    // 自动提交会整页重载：搜索打断输入、筛选弹窗被销毁。
    // 搜索与筛选都必须改成显式提交（回车 / 应用按钮）。
    const codeLines = source.split("\n").filter((line) => !line.trim().startsWith("*") && !line.trim().startsWith("//"));
    const code = codeLines.join("\n");
    // 不允许「输入即提交」的 debounce 模式。
    expect(code).not.toMatch(/onInput=\{scheduleSubmit\}/u);
    expect(code).not.toMatch(/setTimeout\(\(\) => form\.requestSubmit/u);
    // 不允许「搜索/筛选项变化即提交」；看板分组是视图切换，
    // 由它自己的 select onChange 提交，不影响输入与筛选弹窗。
    expect(code).not.toMatch(/onInput=/u);
  });

  it("搜索框按回车才提交，并且有显式提交按钮", async () => {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const source = await fs.readFile(path.join(process.cwd(), "src/app/components/tasks/task-toolbar.tsx"), "utf8");
    // 回车提交表单仍可用，但必须由用户显式触发。
    expect(source).toMatch(/onKeyDown/u);
    expect(source).toMatch(/应用筛选/u);
  });
});

describe("工具栏动作不得触发表单提交", () => {
  it("渲染在筛选表单内的动作按钮不能是 submit 类型", async () => {
    const { TaskToolbar } = await import("./task-toolbar");
    render(
      <TaskToolbar relation="all" view="list" queryString="" relationCounts={{}} projects={[]}
        actions={<button aria-label="状态设置"><span>状态</span></button>} />,
    );
    // 动作按钮渲染在筛选表单内核时，默认 type 会变成 submit，
    // 点击即整页重载 →「状态设置」弹窗不到一秒就消失。
    // 结构上必须把它们放到筛选表单之外。
    const action = screen.getByRole("button", { name: "状态设置" });
    expect(action.closest("form")).toBeNull();
  });
});
