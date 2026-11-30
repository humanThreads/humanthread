// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SmartTeamManualStep, type SmartTeamManualStepProps } from "./smart-team-manual-step";

const nav = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => nav }));

const props: SmartTeamManualStepProps = {
  projectId: "project 1",
  runId: "run/1",
  runRevision: 4,
  step: { key: "manual", name: "提交人工测试", status: "queued", round: 2, attempt: 3, outputKeys: ["report", "record"] },
  attachments: [{ id: "attach-1", name: "测试报告.pdf" }, { id: "attach-2", name: "回归结果.txt" }],
  taskHref: "/tasks/task-1",
};
const running: SmartTeamManualStepProps = { ...props, step: { ...props.step, status: "running" } };
const ok = () => Response.json({ ok: true });
function mockFetch() {
  const fetch = vi.fn<(url: string, request: RequestInit) => Promise<Response>>().mockImplementation(async () => ok());
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
function requestBody(fetch: ReturnType<typeof mockFetch>, call = 0) {
  return JSON.parse(String(fetch.mock.calls[call]![1].body)) as Record<string, unknown>;
}
const parameters = { stepKey: "manual", round: 2, attempt: 3 };
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("智能团队人工工序卡", () => {
  it("领取待执行工序携带修订及轮次，确认成功前不刷新", async () => {
    const fetch = mockFetch();
    let resolveRequest!: (value: Response) => void;
    fetch.mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveRequest = resolve; }));
    render(<SmartTeamManualStep {...props} />);
    expect(screen.getByRole("heading", { name: "提交人工测试" })).toBeTruthy();
    expect(screen.getByText("第 2 轮 · 第 3 次尝试")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "提交完成" })).toBeNull();
    fireEvent.click(button("开始工序"));
    fireEvent.click(button("开始工序"));
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/projects/project%201/smart-team-runs/run%2F1", expect.objectContaining({ method: "POST", headers: { "content-type": "application/json" } }));
    expect(requestBody(fetch)).toEqual({ type: "start_step", commandId: expect.any(String), expectedRevision: 4, ...parameters });
    expect(nav.refresh).not.toHaveBeenCalled();
    resolveRequest(ok());
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1));
  });

  it("各真实产物均选择任务附件后，按输出键提交附件 ID 且不发送客户端校验字段", async () => {
    const fetch = mockFetch();
    render(<SmartTeamManualStep {...running} />);
    expect(screen.getByRole("link", { name: "前往任务页上传附件" }).getAttribute("href")).toBe("/tasks/task-1");
    expect(button("提交完成").disabled).toBe(true);
    expect(within(screen.getByLabelText("report")).getByRole("option", { name: "测试报告.pdf" })).toBeDefined();
    fireEvent.change(screen.getByLabelText("report"), { target: { value: "attach-1" } });
    expect(button("提交完成").disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("record"), { target: { value: "attach-2" } });
    fireEvent.click(button("提交完成"));
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1));
    expect(requestBody(fetch)).toEqual({ type: "complete_step", commandId: expect.any(String), ...parameters,
      evidence: [{ key: "report", artifactId: "attach-1" }, { key: "record", artifactId: "attach-2" }] });
  });

  it("无输出要求时可以提交空证据，任务没有附件时不得提交必需输出", async () => {
    const fetch = mockFetch();
    const view = render(<SmartTeamManualStep {...running} attachments={[]} />);
    expect(button("提交完成").disabled).toBe(true);
    fireEvent.click(button("提交完成"));
    expect(fetch).not.toHaveBeenCalled();
    view.rerender(<SmartTeamManualStep {...running} attachments={[]} step={{ ...running.step, outputKeys: [] }} />);
    fireEvent.click(button("提交完成"));
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1));
    expect(requestBody(fetch)).toEqual({ type: "complete_step", commandId: expect.any(String), ...parameters, evidence: [] });
  });

  it("结果未确认时仅重试原始载荷，不刷新或静默换用命令 ID", async () => {
    const fetch = mockFetch().mockRejectedValueOnce(new Error("connection lost"))
      .mockResolvedValueOnce(Response.json({ ok: false, error: "暂不可用" }, { status: 503 }));
    render(<SmartTeamManualStep {...running} />);
    fireEvent.change(screen.getByLabelText("report"), { target: { value: "attach-1" } });
    fireEvent.change(screen.getByLabelText("record"), { target: { value: "attach-2" } });
    fireEvent.click(button("提交完成"));
    expect((await screen.findByRole("alert")).textContent).toMatch(/未确认/);
    expect(nav.refresh).not.toHaveBeenCalled();
    expect(button("提交完成").disabled).toBe(true);
    expect(screen.getByLabelText<HTMLSelectElement>("report").disabled).toBe(true);
    fireEvent.click(button("重试原操作"));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(button("重试原操作").disabled).toBe(false));
    expect(nav.refresh).not.toHaveBeenCalled();
    fireEvent.click(button("重试原操作"));
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1));
    expect(fetch.mock.calls[1]![1].body).toBe(fetch.mock.calls[0]![1].body);
    expect(fetch.mock.calls[2]![1].body).toBe(fetch.mock.calls[0]![1].body);
  });

  it("明确拒绝后允许修正并生成新命令；同载荷重试则仍用原命令 ID", async () => {
    const reject = () => Response.json({ ok: false, error: "证据版本不匹配" }, { status: 422 });
    const fetch = mockFetch().mockResolvedValueOnce(reject()).mockResolvedValueOnce(reject());
    render(<SmartTeamManualStep {...running} step={{ ...running.step, outputKeys: ["report"] }} />);
    const input = screen.getByLabelText("report");
    fireEvent.change(input, { target: { value: "attach-1" } });
    fireEvent.click(button("提交完成"));
    expect((await screen.findByRole("alert")).textContent).toContain("证据版本不匹配");
    expect(nav.refresh).not.toHaveBeenCalled();
    fireEvent.click(button("提交完成"));
    await waitFor(() => expect(button("提交完成").disabled).toBe(false));
    expect(fetch.mock.calls[1]![1].body).toBe(fetch.mock.calls[0]![1].body);
    fireEvent.change(input, { target: { value: "attach-2" } });
    fireEvent.click(button("提交完成"));
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1));
    expect(requestBody(fetch, 2).commandId).not.toBe(requestBody(fetch).commandId);
    expect(requestBody(fetch, 2).evidence).toEqual([{ key: "report", artifactId: "attach-2" }]);
  });

  it("只记录本人失败及真实理由；正在暂停时必须明确确认工作已停止", async () => {
    const fetch = mockFetch();
    const view = render(<SmartTeamManualStep {...running} />);
    fireEvent.click(button("报告失败"));
    expect(button("提交失败记录").disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("失败原因"), { target: { value: "  本次校验未通过  " } });
    fireEvent.click(button("提交失败记录"));
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1));
    expect(requestBody(fetch)).toEqual({ type: "fail_step", commandId: expect.any(String), ...parameters, reason: "本次校验未通过" });
    view.unmount();
    render(<SmartTeamManualStep {...running} pausing />);
    expect(screen.queryByRole("button", { name: "提交完成" })).toBeNull();
    fireEvent.click(button("确认我已停止工作"));
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(2));
    expect(requestBody(fetch, 1)).toEqual({ type: "acknowledge_pause", commandId: expect.any(String), ...parameters });
  });
});
