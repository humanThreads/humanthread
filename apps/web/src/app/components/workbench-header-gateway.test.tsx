// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WorkbenchGatewayEntry } from "./workbench-gateway-entry";

vi.mock("next/link", async (importOriginal) => {
  const { default: Link } = await importOriginal<typeof import("next/link")>();
  return { default: Link };
});

afterEach(cleanup);

function stubSummary(summary: unknown, ok = true) {
  const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ summary }), {
    status: ok ? 200 : 500,
    headers: { "content-type": "application/json" },
  }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe("顶栏执行网关入口", () => {
  it("没有任何可管理网关时不渲染入口，避免空入口", async () => {
    stubSummary({ totalGroups: 0, abnormalGroups: 0, companies: 0 });
    render(<WorkbenchGatewayEntry />);

    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByRole("link", { name: /执行网关/u })).toBeNull();
  });

  it("有可管理网关时给出直达聚合页的入口", async () => {
    stubSummary({ totalGroups: 2, abnormalGroups: 0, companies: 1 });
    render(<WorkbenchGatewayEntry />);

    const link = await screen.findByRole("link", { name: /执行网关/u });
    expect(link.getAttribute("href")).toBe("/gateways");
  });

  it("全部正常时用可访问名表达，不加异常警示", async () => {
    stubSummary({ totalGroups: 2, abnormalGroups: 0, companies: 1 });
    render(<WorkbenchGatewayEntry />);

    const link = await screen.findByRole("link", { name: /执行网关/u });
    expect(link.getAttribute("aria-label")).toBe("执行网关，2 组，全部在线");
    expect(link.getAttribute("data-gateway-tone")).toBe("positive");
  });

  it("存在异常组时把数量写进可访问名，并给出警示色调", async () => {
    stubSummary({ totalGroups: 3, abnormalGroups: 1, companies: 2 });
    render(<WorkbenchGatewayEntry />);

    const link = await screen.findByRole("link", { name: /执行网关/u });
    expect(link.getAttribute("aria-label")).toBe("执行网关，3 组，1 组异常");
    expect(link.getAttribute("data-gateway-tone")).toBe("warning");
  });

  it("摘要接口失败时静默降级，不渲染入口也不抛错", async () => {
    stubSummary(null, false);
    render(<WorkbenchGatewayEntry />);

    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByRole("link", { name: /执行网关/u })).toBeNull();
  });

  it("网络异常时静默降级", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("offline"));
    vi.stubGlobal("fetch", fetchMock);
    render(<WorkbenchGatewayEntry />);

    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByRole("link", { name: /执行网关/u })).toBeNull();
  });

  it("请求的是固定的摘要接口且禁用缓存", async () => {
    const fetchMock = stubSummary({ totalGroups: 1, abnormalGroups: 0, companies: 1 });
    render(<WorkbenchGatewayEntry />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/gateways/summary");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ cache: "no-store" });
  });
});
