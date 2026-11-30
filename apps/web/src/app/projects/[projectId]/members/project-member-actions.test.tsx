// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectMemberActions } from "./project-member-actions";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

function renderActions(overrides: Partial<Parameters<typeof ProjectMemberActions>[0]> = {}) {
  return render(<ProjectMemberActions
    projectId="project_1"
    projectName="humanthread"
    companyId="company_1"
    canManage
    spaceMemberHref="/companies/company_1/members"
    {...overrides}
  />);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

beforeEach(() => refresh.mockReset());

describe("ProjectMemberActions", () => {
  it("keeps creation and space navigation as page-level actions", () => {
    renderActions();

    expect(screen.getByRole("button", { name: /添加成员/u })).not.toBeNull();
    expect(screen.getByRole("link", { name: /空间成员/u }).getAttribute("href")).toBe("/companies/company_1/members");
  });

  it("shows only space navigation when the reader cannot manage members", () => {
    renderActions({ canManage: false });

    expect(screen.queryByRole("button", { name: /添加成员/u })).toBeNull();
    expect(screen.getByRole("link", { name: /空间成员/u })).not.toBeNull();
  });

  it("hides both actions for a personal-space project", () => {
    renderActions({ companyId: null, spaceMemberHref: null });

    expect(screen.queryByRole("button", { name: /添加成员/u })).toBeNull();
    expect(screen.queryByRole("link", { name: /空间成员/u })).toBeNull();
  });

  it("loads candidates, adds the selected person with the chosen role, and refreshes", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, candidates: [{ id: "user_new", name: "新同事", email: "new@example.com" }] }), { status: 200, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { membershipId: "pm_new" } }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    renderActions();

    await user.click(screen.getByRole("button", { name: /添加成员/u }));
    const candidate = await screen.findByRole("button", { name: /新同事/u });
    await user.click(candidate);
    await user.selectOptions(screen.getByLabelText("项目角色"), "maintainer");
    await user.click(screen.getByRole("button", { name: "添加成员" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/projects/project_1/members/candidates?q=");
    expect(JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit).body))).toEqual({
      action: { type: "add", userId: "user_new", role: "maintainer" },
    });
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  it("disables submission until a candidate is selected", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, candidates: [] }), { status: 200, headers: { "content-type": "application/json" } })));
    renderActions();

    await user.click(screen.getByRole("button", { name: /添加成员/u }));
    const submit = await screen.findByRole("button", { name: "添加成员" });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/没有可添加的公司成员/u)).not.toBeNull();
    expect(Array.from((screen.getByLabelText("项目角色") as HTMLSelectElement).options).map((option) => option.textContent)).toEqual(["维护者", "协作成员", "只读成员"]);
  });
});
