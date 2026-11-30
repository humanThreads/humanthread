import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { openGatewayDatabase } from "../persistence/sqlite";
import { createInMemoryBudgetLedger, createSqliteBudgetLedger } from "./budget-ledger";

const paths: string[] = [];

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("model budget ledger", () => {
  it("reserves before use and settles each retry without overwriting prior cost", async () => {
    const ledger = createInMemoryBudgetLedger();
    await ledger.addBudget({
      taskId: "task-1",
      budgetVersion: 1,
      limitMicroUsd: 10_000,
    });
    const first = await ledger.reserve({
      taskId: "task-1",
      requestId: "request-1",
      estimatedCostMicroUsd: 2_000,
      budgetVersion: 1,
    });
    const retry = await ledger.reserve({
      taskId: "task-1",
      requestId: "request-2",
      estimatedCostMicroUsd: 2_000,
      budgetVersion: 1,
    });
    await ledger.settle(first, { inputTokens: 100, outputTokens: 50, costMicroUsd: 1_500, measurement: "exact" });
    await ledger.settle(retry, { inputTokens: 90, outputTokens: 40, costMicroUsd: 1_300, measurement: "estimated" });

    expect(await ledger.listUsage("task-1")).toEqual([
      expect.objectContaining({ requestId: "request-1", costMicroUsd: 1_500 }),
      expect.objectContaining({ requestId: "request-2", costMicroUsd: 1_300 }),
    ]);
    expect(await ledger.availableMicroUsd("task-1")).toBe(7_200);
  });

  it("is idempotent for reservation and settlement retries", async () => {
    const ledger = createInMemoryBudgetLedger();
    await ledger.addBudget({ taskId: "task-1", budgetVersion: 1, limitMicroUsd: 10_000 });
    const first = await ledger.reserve({
      taskId: "task-1",
      requestId: "request-1",
      estimatedCostMicroUsd: 2_000,
      budgetVersion: 1,
    });
    const duplicate = await ledger.reserve({
      taskId: "task-1",
      requestId: "request-1",
      estimatedCostMicroUsd: 9_000,
      budgetVersion: 1,
    });
    await ledger.settle(first, { inputTokens: 1, outputTokens: 1, costMicroUsd: 1_500, measurement: "exact" });
    await ledger.settle(duplicate, { inputTokens: 999, outputTokens: 999, costMicroUsd: 9_000, measurement: "estimated" });

    expect(duplicate.reservedMicroUsd).toBe(2_000);
    expect(await ledger.listUsage("task-1")).toHaveLength(1);
    expect(await ledger.availableMicroUsd("task-1")).toBe(8_500);
  });

  it("blocks with a stable error when the reservation exceeds the remaining budget", async () => {
    const ledger = createInMemoryBudgetLedger();
    await ledger.addBudget({ taskId: "task-1", budgetVersion: 1, limitMicroUsd: 1_000 });

    await expect(ledger.reserve({
      taskId: "task-1",
      requestId: "request-1",
      estimatedCostMicroUsd: 1_001,
      budgetVersion: 1,
    })).rejects.toMatchObject({ code: "gateway_budget_exhausted" });
  });

  it("resumes only a newer budget version without deleting prior spend", async () => {
    const ledger = createInMemoryBudgetLedger();
    await ledger.addBudget({ taskId: "task-1", budgetVersion: 1, limitMicroUsd: 1_000 });
    const first = await ledger.reserve({ taskId: "task-1", requestId: "request-1", estimatedCostMicroUsd: 1_000, budgetVersion: 1 });
    await ledger.settle(first, { inputTokens: 1, outputTokens: 1, costMicroUsd: 900, measurement: "exact" });
    await ledger.addBudget({ taskId: "task-1", budgetVersion: 2, limitMicroUsd: 2_000 });

    expect(await ledger.availableMicroUsd("task-1")).toBe(1_100);
    await expect(ledger.reserve({ taskId: "task-1", requestId: "request-2", estimatedCostMicroUsd: 800, budgetVersion: 1 }))
      .rejects.toMatchObject({ code: "gateway_budget_version_stale" });
    await expect(ledger.reserve({ taskId: "task-1", requestId: "request-2", estimatedCostMicroUsd: 800, budgetVersion: 2 }))
      .resolves.toMatchObject({ requestId: "request-2" });
  });

  it("never releases a settled request cost", async () => {
    const ledger = createInMemoryBudgetLedger();
    await ledger.addBudget({ taskId: "task-1", budgetVersion: 1, limitMicroUsd: 10_000 });
    const reservation = await ledger.reserve({
      taskId: "task-1",
      requestId: "request-1",
      estimatedCostMicroUsd: 2_000,
      budgetVersion: 1,
    });
    await ledger.settle(reservation, {
      inputTokens: 10,
      outputTokens: 5,
      costMicroUsd: 1_500,
      measurement: "exact",
    });

    await ledger.release(reservation);

    expect(await ledger.listUsage("task-1")).toHaveLength(1);
    expect(await ledger.availableMicroUsd("task-1")).toBe(8_500);
  });

  it("stores durable settlement only for an existing reservation atomically", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-budget-ledger-"));
    paths.push(root);
    const database = await openGatewayDatabase({ path: join(root, "gateway.db"), mode: "single" });
    const ledger = createSqliteBudgetLedger(database);
    await ledger.addBudget({ taskId: "task-1", budgetVersion: 1, limitMicroUsd: 10_000 });

    await expect(ledger.settle({
      taskId: "task-1",
      requestId: "missing-request",
      reservedMicroUsd: 1_000,
      budgetVersion: 1,
    }, {
      inputTokens: 10,
      outputTokens: 5,
      costMicroUsd: 100,
      measurement: "exact",
    })).rejects.toThrow();
    expect(await ledger.listUsage("task-1")).toEqual([]);
    database.close();
  });
});
