// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DocumentProjectSwitcher } from "./document-project-switcher";

describe("DocumentProjectSwitcher", () => {
  it("uses the reviewed project scope menu and reports project changes", async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(<DocumentProjectSwitcher projects={[{ id: "p1", name: "项目一" }]} selectedProjectId="p1" companyDocumentsHref="/documents" onProjectChange={onChange} />);
    const trigger = screen.getByRole("button", { name: /项目范围/ });
    expect(trigger.className).toContain("dashboard-doc-scope__button");
    await user.click(trigger);
    await user.click(screen.getByRole("option", { name: "全部项目" }));
    expect(onChange).toHaveBeenCalledWith(null);
    expect(screen.queryByRole("combobox")).toBeNull();
  });
});
