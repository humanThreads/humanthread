// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { WorkerPoolSettings } from "./worker-pool-settings";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("WorkerPoolSettings", () => {
  it("creates a user-owned pool and reveals its token only after password confirmation", async () => {
    const user = userEvent.setup();
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ pools: [{ id: "a".repeat(32), displayName: "disaster-gpu", status: "active", maxConcurrentRuns: 2, configuration: {}, lastSeenAt: null }] }))
      .mockResolvedValueOnce(Response.json({ pool: { id: "b".repeat(32), displayName: "standard", status: "active", maxConcurrentRuns: 1, configuration: {} }, bootstrapToken: "htwp_created" }, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ bootstrapToken: "htwp_revealed" }));
    vi.stubGlobal("fetch", fetch);
    render(<WorkerPoolSettings projectId="project_1" />);

    expect(await screen.findByText("disaster-gpu")).toBeTruthy();
    await user.type(screen.getByLabelText("Worker Pool 名称"), "standard");
    await user.click(screen.getByRole("button", { name: "创建 Pool" }));
    expect(await screen.findByText("htwp_created")).toBeTruthy();
    expect(screen.queryByText("htwp_revealed")).toBeNull();

    await user.click(screen.getAllByRole("button", { name: "显示 Token" })[0]!);
    await user.type(screen.getByLabelText("当前密码"), "password");
    await user.click(screen.getByRole("button", { name: "确认显示" }));
    await waitFor(() => expect(screen.getByText("htwp_revealed")).toBeTruthy());
    expect(fetch).toHaveBeenLastCalledWith(`/api/worker-pools/${"a".repeat(32)}/token`, expect.objectContaining({ method: "POST" }));
  });

  it("directs model-site management to the execution gateway without posting credentials", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ pools: [] }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: [] }));
    vi.stubGlobal("fetch", fetch);
    render(<WorkerPoolSettings companyId="company_1" projectId="project_1" />);

    expect(await screen.findByText("模型站点与上游凭据由本地执行网关管理。", { exact: false })).toBeTruthy();
    const link = screen.getByRole("link", { name: "打开执行网关管理模型站点" });
    expect(link.getAttribute("href")).toBe("/gateways?company=company_1");
    expect(screen.queryByLabelText("模型站点 Key")).toBeNull();
    expect(screen.queryByRole("button", { name: "新增模型站点" })).toBeNull();
    expect(fetch.mock.calls.every(([url]) => !String(url).includes("/api/worker-model-sites"))).toBe(true);
  });

  it("shows the non-secret live capacity, execution count, health, and last-seen time", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ pools: [{
        id: "a".repeat(32), displayName: "disaster-gpu", status: "active", maxConcurrentRuns: 2,
        configuration: {}, health: "running", capacity: 2, currentRuns: 1,
        lastSeenAt: "2026-08-24T10:00:00.000Z",
        instances: [
          { instanceId: "human-agent-01", health: "running", requestedConcurrency: 1, currentRuns: 1, lastSeenAt: "2026-08-24T10:00:00.000Z" },
          { instanceId: "human-agent-02", health: "idle", requestedConcurrency: 1, currentRuns: 0, lastSeenAt: "2026-08-24T09:59:59.000Z" },
        ],
      }] }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: [] }));
    vi.stubGlobal("fetch", fetch);
    render(<WorkerPoolSettings projectId="project_1" />);

    expect((await screen.findAllByText("运行中")).length).toBe(2);
    expect(screen.getByText("容量").nextElementSibling?.textContent).toBe("1 / 2");
    expect(screen.getAllByText("2026-08-24 10:00:00").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("human-agent-01")).toBeTruthy();
    expect(screen.getByText("human-agent-02")).toBeTruthy();
    expect(screen.getByText("存活实例").nextElementSibling?.textContent).toBe("2");
  });

  it("shows a Kubernetes task group and live replica count instead of historical pod names", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ pools: [{
        id: "a".repeat(32),
        displayName: "ht-agnet",
        status: "active",
        maxConcurrentRuns: 3,
        configuration: {},
        health: "idle",
        capacity: 3,
        currentRuns: 0,
        lastSeenAt: "2026-09-17T10:00:00.000Z",
        runtime: "kubernetes",
        taskGroupName: "ht-agnet",
        aliveInstanceCount: 3,
        instances: [],
      }] }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: [] }));
    vi.stubGlobal("fetch", fetch);
    render(<WorkerPoolSettings projectId="project_1" />);

    expect(await screen.findByText("Kubernetes · ht-agnet · 并发上限 3")).toBeTruthy();
    expect(screen.getByText("存活实例").nextElementSibling?.textContent).toBe("3");
  });

  it("requires confirmation before deleting a Worker Pool", async () => {
    const user = userEvent.setup();
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ pools: [{ id: "a".repeat(32), displayName: "standard", status: "active", maxConcurrentRuns: 1, configuration: {} }] }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    render(<WorkerPoolSettings />);

    expect(await screen.findByText("standard")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "删除 Worker Pool standard" }));
    expect(screen.getByRole("dialog").textContent).toContain("standard");
    expect(fetch).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "确认删除 Worker Pool" }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("standard")).toBeNull();
  });

  it("keeps Worker Pool delete triggers visually identical while preserving unique accessible names", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ pools: [
        { id: "a".repeat(32), displayName: "disaster", status: "revoked", maxConcurrentRuns: 1, configuration: {} },
        { id: "b".repeat(32), displayName: "human-agent", status: "revoked", maxConcurrentRuns: 2, configuration: {} },
      ] }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: [] }));
    vi.stubGlobal("fetch", fetch);
    render(<WorkerPoolSettings />);

    const disaster = await screen.findByRole("button", { name: "删除 Worker Pool disaster" });
    const humanAgent = screen.getByRole("button", { name: "删除 Worker Pool human-agent" });

    expect(disaster.textContent?.trim()).toBe("删除 Worker Pool");
    expect(humanAgent.textContent?.trim()).toBe("删除 Worker Pool");
  });
});
