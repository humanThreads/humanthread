// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectSettingsTabs } from "./project-settings-tabs";

afterEach(cleanup);

describe("ProjectSettingsTabs", () => {
  it("renders remaining project configuration navigation without a Worker deployment entry", () => {
    render(<ProjectSettingsTabs projectId="project_1" activeTab="environment" canEdit><div>内容</div></ProjectSettingsTabs>);

    expect(screen.getByRole("link", { name: "项目概览" }).getAttribute("href")).toBe("/projects/project_1/settings?tab=overview");
    expect(screen.getByRole("link", { name: "环境与凭证" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "执行网关" }).getAttribute("href")).toBe("/projects/project_1/settings?tab=gateway");
    expect(screen.queryByRole("link", { name: "Worker 部署" })).toBeNull();
  });

  it("does not expose editable configuration navigation to read-only members", () => {
    render(<ProjectSettingsTabs projectId="project_1" activeTab="overview" canEdit={false}><div>内容</div></ProjectSettingsTabs>);

    expect(screen.queryByRole("link", { name: "环境与凭证" })).toBeNull();
    expect(screen.queryByRole("link", { name: "执行网关" })).toBeNull();
    expect(screen.getByText("内容")).toBeTruthy();
  });
});
