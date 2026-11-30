// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useTaskDetailCollection } from "./use-task-detail-collection";
const page = { total: 3, limit: 1, hasMore: true, nextCursor: "next" };
const initial = [{ id: "a" }];
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
function response(items: Array<{ id: string }>, total = 3) { return new Response(JSON.stringify({ ok: true, items, pageInfo: { ...page, total, hasMore: false, nextCursor: null } })); }
describe("任务集合客户端分页", () => {
  it("旧render闭包在任务或同任务首屏更新后不能启动读取", async () => {
    const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher);
    const { result, rerender } = renderHook(({ rows }) => useTaskDetailCollection({ taskId: "t", collection: "comments", initialItems: rows, initialPage: page }), { initialProps: { rows: initial } });
    const staleRefresh = result.current.refresh;
    rerender({ rows: [{ id: "new-projection" }] });
    await act(() => staleRefresh());
    expect(fetcher).not.toHaveBeenCalled();
    expect(result.current.items).toEqual([{ id: "new-projection" }]);
  });
  it("追加真实ID去重，失败保留旧页且可以重试", async () => {
    const fetcher = vi.fn().mockRejectedValueOnce(new Error("暂时不可用")).mockResolvedValueOnce(response([{ id: "a" }, { id: "b" }]));
    vi.stubGlobal("fetch", fetcher);
    const { result } = renderHook(() => useTaskDetailCollection({ taskId: "t", collection: "comments", initialItems: initial, initialPage: page, includeArchived: true }));
    await act(() => result.current.loadMore());
    expect(result.current.error).toBe("暂时不可用");
    expect(result.current.items).toEqual(initial);
    await act(() => result.current.loadMore());
    expect(result.current.items.map((item) => item.id)).toEqual(["a", "b"]);
    expect(result.current.error).toBeNull();
    expect(fetcher.mock.calls[1]![0]).toContain("cursor=next");
    expect(fetcher.mock.calls[1]![0]).toContain("includeArchived=true");
  });
  it("切任务取消旧请求且丢弃延迟结果，首屏props刷新重置分页", async () => {
    let resolve!: (value: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((done) => { resolve = done; })));
    const { result, rerender } = renderHook(({ taskId, rows }) => useTaskDetailCollection({ taskId, collection: "comments", initialItems: rows, initialPage: page }), { initialProps: { taskId: "t", rows: initial } });
    let pending!: Promise<void>;
    act(() => { pending = result.current.loadMore(); });
    rerender({ taskId: "other", rows: [{ id: "other-row" }] });
    await act(async () => { resolve(response([{ id: "stale" }])); await pending; });
    expect(result.current.items).toEqual([{ id: "other-row" }]);
    rerender({ taskId: "other", rows: [{ id: "fresh" }] });
    await waitFor(() => expect(result.current.items).toEqual([{ id: "fresh" }]));
  });
  it("写后刷新请求首屏不沿用旧游标，旧全量模式不会发分页请求", async () => {
    const fetcher = vi.fn().mockResolvedValue(response([{ id: "real" }], 4));
    vi.stubGlobal("fetch", fetcher);
    const { result } = renderHook(() => useTaskDetailCollection({ taskId: "t", collection: "comments", initialItems: initial, initialPage: page }));
    await act(() => result.current.refresh());
    expect(fetcher.mock.calls[0]![0]).not.toContain("cursor=");
    expect(result.current.items).toEqual([{ id: "real" }]);
    expect(result.current.pageInfo?.total).toBe(4);
    const legacy = renderHook(() => useTaskDetailCollection({ taskId: "t", collection: "comments", initialItems: initial }));
    await act(() => legacy.result.current.loadMore());
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
