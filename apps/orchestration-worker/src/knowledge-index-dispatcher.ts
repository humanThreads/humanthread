import { prisma } from "@humanthread/db";

interface QueuedKnowledgeIndexJob {
  id: string;
  status: string;
  version: number;
}

export interface KnowledgeIndexDispatcherDependencies {
  listQueued(limit: number): Promise<QueuedKnowledgeIndexJob[]>;
  markDispatched(job: QueuedKnowledgeIndexJob): Promise<void>;
  dispatch(input: { jobId: string; indexerUrl: string; token?: string; signal: AbortSignal }): Promise<unknown>;
}

const DEFAULT_DEPENDENCIES: KnowledgeIndexDispatcherDependencies = {
  listQueued: (limit) => prisma.knowledgeIndexJob.findMany({
    where: { status: "queued" },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: limit,
    select: { id: true, status: true, version: true },
  }),
  markDispatched: async (job) => {
    await prisma.knowledgeIndexJob.updateMany({
      where: { id: job.id, status: { in: ["running", "active"] } },
      data: { heartbeatAt: new Date() },
    });
  },
  dispatch: async ({ jobId, indexerUrl, token, signal }) => {
    const response = await fetch(new URL("/v1/index-jobs", indexerUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jobId }),
      signal,
    });
    if (!response.ok) {
      throw new Error(`Knowledge indexer dispatch failed: HTTP ${response.status}`);
    }
    return response.json().catch(() => ({}));
  },
};

/**
 * Claims queued KnowledgeIndexJob rows and hands each one to the index service.
 * The service performs the atomic claim, so a failed dispatch leaves the row
 * queued and it is retried on the next worker iteration.
 */
export async function dispatchQueuedKnowledgeIndexJobs(input: {
  limit?: number;
  indexerUrl?: string;
  token?: string;
  concurrency?: number;
  budgetMs?: number;
  signal?: AbortSignal;
  dependencies?: Partial<KnowledgeIndexDispatcherDependencies>;
} = {}): Promise<{ dispatched: number; skipped: number; failed: number }> {
  const dependencies = { ...DEFAULT_DEPENDENCIES, ...input.dependencies };
  const indexerUrl = (input.indexerUrl ?? process.env.HUMANTHREAD_KNOWLEDGE_INDEXER_URL ?? "").trim();
  if (!indexerUrl) return { dispatched: 0, skipped: 0, failed: 0 };
  const token = input.token ?? process.env.HUMANTHREAD_KNOWLEDGE_INDEXER_TOKEN?.trim();
  const limit = boundedInteger(input.limit ?? 20, 1, 100, "limit");
  const concurrency = boundedInteger(input.concurrency ?? 2, 1, 8, "concurrency");
  const budgetMs = boundedInteger(input.budgetMs ?? 5_000, 1, 120_000, "budgetMs");
  const controller = new AbortController();
  const abort = () => controller.abort();
  input.signal?.addEventListener("abort", abort, { once: true });
  if (input.signal?.aborted) abort();
  const timer = setTimeout(abort, budgetMs);
  try {
    if (controller.signal.aborted) return { dispatched: 0, skipped: 0, failed: 0 };
    const jobs = (await dependencies.listQueued(limit)).slice(0, limit);
    let dispatched = 0;
    let failed = 0;
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
      while (!controller.signal.aborted && next < jobs.length) {
        const job = jobs[next++]!;
        try {
          await dependencies.dispatch({ jobId: job.id, indexerUrl, ...(token ? { token } : {}), signal: controller.signal });
          controller.signal.throwIfAborted();
          await dependencies.markDispatched(job);
          dispatched += 1;
        } catch {
          failed += 1;
        }
      }
    }));
    return { dispatched, skipped: jobs.length - next, failed };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", abort);
  }
}

function boundedInteger(value: number, min: number, max: number, name: string): number {
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid knowledge index dispatcher ${name}`);
  return value;
}
