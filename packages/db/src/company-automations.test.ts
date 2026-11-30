import { describe, expect, it } from "vitest";

import { createCompanyAutomation, listCompanyAutomations, retryAutomationOccurrence, setCompanyAutomationStatus } from "./company-automations";

describe("listCompanyAutomations", () => {
  it("maps automation bindings and partial failures without inventing schedules", async () => {
    const result = await listCompanyAutomations({ companyId: "c1", db: { companyAutomation: { findMany: async () => [{
      id: "a".repeat(32), name: "每日检查", status: "degraded", workflowVersion: "wf-1", cron: "0 9 * * *", timezone: "Asia/Shanghai",
      overlapPolicy: "skip", misfirePolicy: "run-once", concurrency: 2, budget: "20 元", nextRunAt: new Date("2026-11-08T01:00:00Z"), ownerUserId: "u1",
      bindings: [{ projectId: "p1", authorized: false, pool: null, lastResult: "授权撤销" }],
      occurrences: [{ id: "o1", scheduledFor: new Date("2026-11-07T01:00:00Z"), status: "partially-failed", affectedProjects: 1, failureSummary: "授权撤销", runId: "r1" }],
    }] } } });
    expect(result[0]).toMatchObject({ status: "degraded", concurrency: 2 });
    expect(result[0]!.projects[0]!.authorized).toBe(false);
    expect(result[0]!.occurrences[0]!.runHref).toBe("/runs/r1");
  });

  it("fails closed for unknown status and missing schedule", async () => {
    const result = await listCompanyAutomations({ companyId: "c1", db: { companyAutomation: { findMany: async () => [{
      id: "b".repeat(32), name: "x", status: "unknown", workflowVersion: "w", cron: "x", timezone: "UTC",
      overlapPolicy: "x", misfirePolicy: "x", concurrency: 0, budget: "", nextRunAt: null, ownerUserId: "u", bindings: [], occurrences: [],
    }] } } });
    expect(result[0]).toMatchObject({ status: "paused", overlapPolicy: "skip", misfirePolicy: "skip", nextRunAt: null });
  });
});

describe("createCompanyAutomation", () => {
  it("validates cron and timezone", async () => {
    const db = { companyAutomation: { create: async () => ({}) } };
    await expect(createCompanyAutomation({ companyId: "c", name: "a", workflowVersion: "w", cron: "bad", timezone: "UTC", budget: "1", ownerUserId: "u", db }))
      .rejects.toMatchObject({ code: "automation_cron_invalid" });
  });

  it("creates active automation with project bindings", async () => {
    let payload: any;
    const db = { companyAutomation: { create: async ({ data }: any) => { payload = data; return data; } } };
    await createCompanyAutomation({ companyId: "c", name: "每日", workflowVersion: "wf-1", cron: "0 9 * * *", timezone: "Asia/Shanghai", budget: "20 元", ownerUserId: "u", projectIds: ["p1", "p2"], db });
    expect(payload.bindings.create).toHaveLength(2);
    expect(payload.status).toBe("active");
  });
});

describe("automation commands", () => {
  it("pauses only company automations and rejects missing", async () => {
    const db = { companyAutomation: { updateMany: async () => ({ count: 0 }) } };
    await expect(setCompanyAutomationStatus({ companyId: "c", automationId: "a", status: "paused", db }))
      .rejects.toMatchObject({ code: "automation_not_found" });
  });

  it("retries only failed occurrences", async () => {
    const db = { automationOccurrence: { updateMany: async () => ({ count: 0 }) } };
    await expect(retryAutomationOccurrence({ companyId: "c", occurrenceId: "o", db }))
      .rejects.toMatchObject({ code: "automation_occurrence_not_retryable" });
  });
});
