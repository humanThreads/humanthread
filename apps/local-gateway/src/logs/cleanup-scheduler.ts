import type { LogCleanupRuntime } from "./cleanup-runtime";

/**
 * 清理调度器：按设计文档 §7.3 在清理窗口内自动执行一次。
 *
 * 约束：
 * - 只在该窗口内执行；窗口外直接跳过，不做“任何时刻都能删”的危险默认；
 * - 每天一个稳定 cleanupId（`auto-YYYY-MM-DD`），同一天重复 tick 幂等；
 * - 备节点不执行（HA 下两台同时删同一批文件会互相踩）；
 * - 任何异常都收敛成 `failed` 结果，绝不把错误抛进定时器。
 */
export type LogCleanupSchedulerOutcome =
  | { status: "completed" | "partial" | "dry_run"; cleanupId: string; deletedBytes: number }
  | { status: "skipped"; reason: "not_leader" | "outside_cleanup_window" | "nothing_to_clean" }
  | { status: "failed"; errorCode: string };

export interface LogCleanupScheduler {
  runOnce(): Promise<LogCleanupSchedulerOutcome>;
  /** 当日稳定批次号：`auto-YYYY-MM-DD`（本地日期，与清理窗口同一时区口径）。 */
  cleanupIdFor(date: Date): string;
}

export function createLogCleanupScheduler(input: {
  cleanup: Pick<LogCleanupRuntime, "execute" | "policy">;
  isLeader: () => boolean | Promise<boolean>;
  now?: () => Date;
}): LogCleanupScheduler {
  const now = input.now ?? (() => new Date());

  const cleanupIdFor = (date: Date): string => {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `auto-${year}-${month}-${day}`;
  };

  return {
    cleanupIdFor,
    async runOnce(): Promise<LogCleanupSchedulerOutcome> {
      try {
        const leader = await input.isLeader();
        if (!leader) return { status: "skipped", reason: "not_leader" };
        const at = now();
        const result = await input.cleanup.execute({
          cleanupId: cleanupIdFor(at),
          now: at,
          operator: "scheduler",
        });
        if (result.status === "skipped") return result;
        return {
          status: result.status,
          cleanupId: result.audit.cleanupId,
          deletedBytes: result.deletedBytes,
        };
      } catch (error: unknown) {
        return {
          status: "failed",
          errorCode: error && typeof error === "object" && "code" in error
            ? String(error.code).slice(0, 96)
            : "gateway_log_cleanup_scheduler_failed",
        };
      }
    },
  };
}
