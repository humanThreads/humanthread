// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectMemberRoster } from "./project-member-manager";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

const members = [
  {
    membershipId: "pm_owner",
    userId: "user_owner",
    name: "caotingyi",
    email: "owner@example.com",
    role: "owner",
    joinedLabel: "07/28 23:38",
    lastSeenLabel: "未记录",
  },
  {
    membershipId: "pm_viewer",
    userId: "user_viewer",
    name: "只读同事",
    email: "viewer@example.com",
    role: "viewer",
    joinedLabel: "08/01 09:00",
    lastSeenLabel: "08/02 10:00",
  },
];

function renderRoster(overrides: Partial<Parameters<typeof ProjectMemberRoster>[0]> = {}) {
  return render(<ProjectMemberRoster
    projectId="project_1"
    projectName="humanthread"
    companyId="company_1"
    canManage
    spaceLabel="Gelsang"
    members={members}
    {...overrides}
  />);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

beforeEach(() => refresh.mockReset());

describe("ProjectMemberRoster", () => {
  it("renders the roster inside the section without its own action buttons", () => {
    renderRoster();

    expect(screen.getByText("caotingyi")).not.toBeNull();
    expect(screen.getByText("只读同事")).not.toBeNull();
    expect(screen.getByText("2 人 · 仅作用于 humanthread")).not.toBeNull();
    expect(screen.queryByRole("button", { name: /添加成员/u })).toBeNull();
    expect(screen.queryByRole("link", { name: /空间成员/u })).toBeNull();
  });

  it("only offers removal for non-owner members when the reader can manage", () => {
    renderRoster();

    expect(screen.getAllByRole("button", { name: "移除" })).toHaveLength(1);
  });

  it("hides removal when the reader cannot manage the roster", () => {
    renderRoster({ canManage: false });

    expect(screen.queryByRole("button", { name: "移除" })).toBeNull();
  });

  it("hides removal for personal-space projects", () => {
    renderRoster({ companyId: null });

    expect(screen.queryByRole("button", { name: "移除" })).toBeNull();
    expect(screen.getByText(/个人空间项目只有所有者本人/u)).not.toBeNull();
  });

  it("removes a member after confirmation and refreshes", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, result: { membershipId: "pm_viewer" } }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    renderRoster();

    await user.click(screen.getByRole("button", { name: "移除" }));
    await user.click(await screen.findByRole("button", { name: "确认移除" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body))).toEqual({
      action: { type: "remove", membershipId: "pm_viewer" },
    });
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });
});
