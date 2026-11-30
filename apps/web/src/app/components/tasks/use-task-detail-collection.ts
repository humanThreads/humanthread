"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import type { TaskCollectionPageInfo, TaskDetailCollection } from "../../../lib/tasks/task-detail-pagination";

export function useTaskDetailCollection<T extends { id: string }>(input: {
  taskId: string; collection: TaskDetailCollection; initialItems: T[];
  initialPage?: TaskCollectionPageInfo | undefined; includeArchived?: boolean | undefined; generation?: unknown;
}) {
  const [items, setItems] = useState(input.initialItems);
  const [pageInfo, setPageInfo] = useState(input.initialPage);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryRefresh, setRetryRefresh] = useState(false);
  const active = useRef<AbortController | null>(null);
  // Every server projection owns a lifetime, including closures invoked only
  // after a mutation finishes. Cleanup invalidates those closures as well.
  const lifetime = useMemo(() => ({ taskId: input.taskId, collection: input.collection, includeArchived: input.includeArchived, initialItems: input.initialItems, initialPage: input.initialPage, generation: input.generation }), [input.taskId, input.collection, input.includeArchived, input.initialItems, input.initialPage, input.generation]);
  const mountedProjection = useRef<unknown>(null);
  useEffect(() => {
    mountedProjection.current = lifetime;
    active.current?.abort(); active.current = null;
    // A new server projection replaces all previously loaded pages.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setItems(input.initialItems);
    setPageInfo(input.initialPage); setPending(false); setError(null); setRetryRefresh(false);
    return () => { mountedProjection.current = null; active.current?.abort(); active.current = null; };
  }, [input.initialItems, input.initialPage, lifetime]);

  async function read(refresh: boolean) {
    if (mountedProjection.current !== lifetime) return;
    if (!pageInfo || (!refresh && (!pageInfo.hasMore || !pageInfo.nextCursor))) return;
    if (active.current && !refresh) return;
    active.current?.abort();
    const controller = new AbortController(); active.current = controller;
    setPending(true); setError(null); setRetryRefresh(refresh);
    try {
      const params = new URLSearchParams({ limit: String(pageInfo.limit), includeArchived: String(input.includeArchived ?? false) });
      if (!refresh) params.set("cursor", pageInfo.nextCursor!);
      const response = await fetch(`/api/tasks/${encodeURIComponent(input.taskId)}/collections/${input.collection}?${params}`, { signal: controller.signal });
      const body = await response.json() as { ok?: boolean; items?: T[]; pageInfo?: TaskCollectionPageInfo; error?: string };
      if (!response.ok || !body.ok || !Array.isArray(body.items) || !body.pageInfo) throw new Error(body.error ?? "加载失败，请重试");
      if (controller.signal.aborted || active.current !== controller) return;
      const nextItems = body.items;
      setItems((current) => [...new Map((refresh ? nextItems : [...current, ...nextItems]).map((item) => [item.id, item])).values()]);
      setPageInfo(body.pageInfo); setRetryRefresh(false);
    } catch (failure) {
      if (!controller.signal.aborted && active.current === controller) setError(failure instanceof Error ? failure.message : "加载失败，请重试");
    } finally {
      if (active.current === controller) { active.current = null; setPending(false); }
    }
  }
  return { items, pageInfo, pending, error, loadMore: () => read(false), refresh: () => read(true), retry: () => read(retryRefresh) };
}
