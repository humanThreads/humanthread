// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectResourcePanel } from "./project-resource-panel";

afterEach(cleanup);

describe("ProjectResourcePanel", () => {
  it("将智能团队作为可发现的项目资源入口呈现", () => {
    render(<ProjectResourcePanel projectId="project_1" resources={{ documents: 3, members: 4, activities: 8, automationState: "未配置" }} />);
    const entry = screen.getByRole("link", { name: /智能团队/ });
    expect(entry.getAttribute("href")).toBe("/projects/project_1/smart-teams");
    expect(entry.textContent).toContain("团队、模板、派发与验收");
  });
});
