// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: push, push }) }));
vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: unknown }) => <a href={href}>{children as never}</a> }));

import { ProjectMemberActions } from "./project-member-actions";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  push.mockReset();
});

function stub(candidates: Array<{ id: string; name: string; email: string | null }>) {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, candidates }) })));
}

const base = { projectId: "p1", projectName: "humanthread", companyId: "c1", canManage: true, spaceMemberHref: null };

describe("项目成员页的添加成员弹窗", () => {
  it("候选为空时说明原因并给出下一步，而不是只显示没有成员", async () => {
    stub([]);
    render(<ProjectMemberActions {...base} />);
    fireEvent.click(screen.getByRole("button", { name: /添加成员/ }));
    await waitFor(() => expect(screen.getByText(/没有可添加的公司成员/)).toBeTruthy());
    expect(screen.getByText(/公司 owner \/ admin 已默认拥有项目访问权/)).toBeTruthy();
  });

  it("选中候选后可以直接改角色并提交，提交前不允许空选择", async () => {
    stub([{ id: "u1", name: "caotingyi", email: "caotingyi@example.com" }]);
    render(<ProjectMemberActions {...base} />);
    fireEvent.click(screen.getByRole("button", { name: /添加成员/ }));
    const submit = await screen.findByRole("button", { name: /^添加成员$/ });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    const candidate = await screen.findByRole("button", { name: /caotingyi/ });
    fireEvent.click(candidate);
    await waitFor(() => expect((screen.getByRole("button", { name: /^添加成员$/ }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByLabelText("项目角色")).toBeTruthy();
  });

  it("搜索关键词变化会重新请求候选，避免用户以为列表是全部人", async () => {
    const fetchMock = vi.fn(async (_url?: unknown) => ({ ok: true, json: async () => ({ ok: true, candidates: [] }) }));
    vi.stubGlobal("fetch", fetchMock);
    render(<ProjectMemberActions {...base} />);
    fireEvent.click(screen.getByRole("button", { name: /添加成员/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const input = screen.getByLabelText("搜索候选成员");
    fireEvent.change(input, { target: { value: "cao" } });
    await waitFor(() => expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("q=cao"))).toBe(true));
  });

  it("无管理权限时不渲染添加入口", () => {
    stub([]);
    render(<ProjectMemberActions {...base} canManage={false} />);
    expect(screen.queryByRole("button", { name: /添加成员/ })).toBeNull();
  });
});
