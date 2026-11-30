import type { ExecutionReportStore } from "../worker/execution-report-store";
import type { ExecutionPlatformReporter } from "./execution-reporter";

export async function flushExecutionReports(input: {
  reports: ExecutionReportStore;
  reporter: ExecutionPlatformReporter;
  now?: () => Date;
  limit?: number;
}): Promise<{ sent: number; failed: number }> {
  const now = (input.now ?? (() => new Date()))();
  const pending = await input.reports.pending({ now, limit: input.limit ?? 100 });
  let sent = 0;
  let failed = 0;
  for (const stored of pending) {
    try {
      await input.reporter.report({
        taskId: stored.taskId,
        slotId: stored.slotId,
        stored,
      });
      await input.reports.markDelivered({ reportId: stored.id, now });
      sent += 1;
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code
        : "gateway_execution_report_delivery_failed";
      await input.reports.markFailed({ reportId: stored.id, now, code });
      failed += 1;
    }
  }
  return { sent, failed };
}
