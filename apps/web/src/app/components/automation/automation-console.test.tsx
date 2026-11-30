// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";

import type { AutomationView } from "../../../lib/automation/contracts";
import { AutomationConsole } from "./automation-console";

afterEach(cleanup);

const automation: AutomationView = {
  id: "a".repeat(32), name: "每日交付检查", status: "degraded", workflowVersion: "wf-3",
  cron: "0 9 * * *", timezone: "Asia/Shanghai", overlapPolicy: "skip", misfirePolicy: "run-once",
  concurrency: 2, budget: "50 元/次", nextRunAt: "2026-11-08T01:00:00.000Z", owner: "owner",
  projects: [{ projectId: "p", projectName: "交付平台", authorized: false, pool: null, lastResult: "部分失败" }],
  occurrences: [{ id: "o", scheduledFor: "2026-11-07T01:00:00.000Z", status: "partially-failed", affectedProjects: 1, failureSummary: "项目授权已撤销", runHref: null }],
};

describe("AutomationConsole", () => {
  it("shows pending backend without faking schedules", () => {
    render(<AutomationConsole backend="pending" automations={[]} canManage />);
    expect(screen.getByRole("status").textContent).toContain("后端尚未接入");
    expect(screen.getByText("还没有 Automation")).toBeTruthy();
    expect((screen.getByRole("button", { name: "新建 Automation" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows an empty connected state without a backend-pending banner", () => {
    render(<AutomationConsole backend="connected" automations={[]} canManage />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("还没有 Automation")).toBeTruthy();
  });

  it("renders degraded bindings and partial failures", async () => {
    render(<AutomationConsole backend="connected" automations={[automation]} canManage={false} companyId="company-a" />);
    expect(screen.getByText("每日交付检查")).toBeTruthy();
    expect(screen.getByText("降级")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "新建 Automation" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /每日交付检查/u }));
    expect(screen.getAllByText(/授权已撤销/u).length).toBeGreaterThan(0);
    expect(screen.getByText(/部分失败/u)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "暂停" })).toBeNull();
  });

  it("shows multi-project bindings and management actions for managers", async () => {
    const multi = { ...automation, projects: [
      { projectId: "p1", projectName: "项目一", authorized: true, pool: "pool-a", lastResult: "完成" },
      { projectId: "p2", projectName: "项目二", authorized: true, pool: "pool-b", lastResult: "失败" },
    ] };
    render(<AutomationConsole backend="connected" automations={[multi]} canManage companyId="company-a" />);
    await userEvent.click(screen.getByRole("button", { name: /每日交付检查/u }));
    expect(screen.getAllByText(/项目/).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "暂停" })).toBeTruthy();
  });
});
