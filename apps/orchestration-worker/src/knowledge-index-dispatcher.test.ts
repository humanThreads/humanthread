import { describe, expect, it, vi } from "vitest";

import { dispatchQueuedKnowledgeIndexJobs } from "./knowledge-index-dispatcher";

describe("dispatchQueuedKnowledgeIndexJobs", () => {
  it("整批预算取消慢请求，限制并发且停止启动剩余任务", async () => {
    vi.useFakeTimers();
    const jobs = Array.from({ length: 5 }, (_, index) => ({ id: String(index), status: "queued", version: 1 }));
    const markDispatched = vi.fn();
    const signals: AbortSignal[] = [];
    const dispatch = vi.fn(({ signal }: { signal: AbortSignal }) => {
      signals.push(signal);
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    });
    try {
      const pending = dispatchQueuedKnowledgeIndexJobs({
        indexerUrl: "http://indexer.local", concurrency: 2, budgetMs: 50,
        dependencies: { listQueued: vi.fn(async () => jobs), dispatch, markDispatched },
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(dispatch).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(50);
      expect(await pending).toEqual({ dispatched: 0, skipped: 3, failed: 2 });
      expect(signals.every((signal) => signal.aborted)).toBe(true);
      expect(markDispatched).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("退出信号取消全部已启动请求并等待收集", async () => {
    const controller = new AbortController();
    const dispatch = vi.fn(({ signal }: { signal: AbortSignal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const pending = dispatchQueuedKnowledgeIndexJobs({
      indexerUrl: "http://indexer.local", signal: controller.signal,
      dependencies: { listQueued: vi.fn(async () => [{ id: "a", status: "queued", version: 1 }]), dispatch, markDispatched: vi.fn() },
    });
    await Promise.resolve();
    controller.abort();
    expect(await pending).toEqual({ dispatched: 0, skipped: 0, failed: 1 });
  });

  it.each([{ concurrency: 0 }, { concurrency: 9 }, { budgetMs: 0 }, { budgetMs: 120001 }, { limit: 101 }])("拒绝超界配置 %j", async (options) => {
    await expect(dispatchQueuedKnowledgeIndexJobs({ indexerUrl: "http://indexer.local", ...options, dependencies: { listQueued: vi.fn(async () => []) } })).rejects.toThrow();
  });
  it("claims queued jobs and dispatches them idempotently by job id", async () => {
    const jobs = [
      { id: "a".repeat(32), status: "queued", version: 1 },
      { id: "b".repeat(32), status: "queued", version: 1 },
    ];
    const listQueued = vi.fn(async () => jobs);
    const markDispatched = vi.fn(async () => undefined);
    const dispatch = vi.fn(async () => ({ ok: true }));

    const result = await dispatchQueuedKnowledgeIndexJobs({
      limit: 10,
      indexerUrl: "http://indexer.local",
      dependencies: { listQueued, markDispatched, dispatch },
    });

    expect(result).toEqual({ dispatched: 2, skipped: 0, failed: 0 });
    expect(dispatch).toHaveBeenCalledWith({ jobId: "a".repeat(32), indexerUrl: "http://indexer.local", signal: expect.any(AbortSignal) });
    expect(dispatch).toHaveBeenCalledWith({ jobId: "b".repeat(32), indexerUrl: "http://indexer.local", signal: expect.any(AbortSignal) });
    expect(markDispatched).toHaveBeenCalledTimes(2);
  });

  it("取消后非协作请求即使成功也不写派发心跳", async () => {
    const controller = new AbortController();
    let resolve!: (value: unknown) => void;
    const markDispatched = vi.fn();
    const pending = dispatchQueuedKnowledgeIndexJobs({
      indexerUrl: "http://indexer.local", signal: controller.signal,
      dependencies: {
        listQueued: vi.fn(async () => [{ id: "a", status: "queued", version: 1 }]),
        dispatch: vi.fn(() => new Promise((done) => { resolve = done; })), markDispatched,
      },
    });
    await Promise.resolve();
    controller.abort();
    resolve({ ok: true });
    expect(await pending).toEqual({ dispatched: 0, skipped: 0, failed: 1 });
    expect(markDispatched).not.toHaveBeenCalled();
  });

  it("默认HTTP派发传递取消信号，退出后请求被取消且已收集", async () => {
    const controller = new AbortController();
    let requestSignal!: AbortSignal;
    const fetchMock = vi.fn((_url: unknown, init: RequestInit) => {
      requestSignal = init.signal as AbortSignal;
      return new Promise<Response>((_, reject) => requestSignal.addEventListener("abort", () => reject(requestSignal.reason), { once: true }));
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const pending = dispatchQueuedKnowledgeIndexJobs({
        indexerUrl: "http://indexer.local", signal: controller.signal,
        dependencies: { listQueued: vi.fn(async () => [{ id: "a", status: "queued", version: 1 }]), markDispatched: vi.fn() },
      });
      await Promise.resolve();
      expect(fetchMock).toHaveBeenCalledOnce();
      controller.abort();
      expect(await pending).toEqual({ dispatched: 0, skipped: 0, failed: 1 });
      expect(requestSignal.aborted).toBe(true);
    } finally { vi.unstubAllGlobals(); }
  });

  it("does not dispatch when the indexer is not configured", async () => {
    const listQueued = vi.fn();
    const dispatch = vi.fn();
    await expect(dispatchQueuedKnowledgeIndexJobs({
      limit: 10,
      indexerUrl: "",
      dependencies: { listQueued, markDispatched: vi.fn(), dispatch },
    })).resolves.toEqual({ dispatched: 0, skipped: 0, failed: 0 });
    expect(listQueued).not.toHaveBeenCalled();
  });

  it("keeps a failed dispatch queued for a later retry", async () => {
    const listQueued = vi.fn(async () => [{ id: "a".repeat(32), status: "queued", version: 1 }]);
    const markDispatched = vi.fn(async () => undefined);
    const dispatch = vi.fn(async () => { throw new Error("indexer down"); });

    const result = await dispatchQueuedKnowledgeIndexJobs({
      limit: 10,
      indexerUrl: "http://indexer.local",
      dependencies: { listQueued, markDispatched, dispatch },
    });

    expect(result).toEqual({ dispatched: 0, skipped: 0, failed: 1 });
    expect(markDispatched).not.toHaveBeenCalled();
  });
});
