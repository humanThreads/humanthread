import { z } from "zod";

import type { GatewayDatabase } from "../persistence/sqlite";

const addBudgetInputSchema = z.object({
  taskId: z.string().trim().min(1).max(191),
  budgetVersion: z.number().int().positive(),
  limitMicroUsd: z.number().int().nonnegative(),
}).strict();

const reserveInputSchema = z.object({
  taskId: z.string().trim().min(1).max(191),
  requestId: z.string().trim().min(1).max(191),
  estimatedCostMicroUsd: z.number().int().nonnegative(),
  budgetVersion: z.number().int().positive(),
}).strict();

const providerUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  costMicroUsd: z.number().int().nonnegative(),
  measurement: z.enum(["exact", "estimated"]),
  estimatedBy: z.string().trim().min(1).max(64).optional(),
}).strict();

export interface BudgetReservation {
  taskId: string;
  requestId: string;
  reservedMicroUsd: number;
  budgetVersion: number;
}

export interface UsageEntry {
  taskId: string;
  requestId: string;
  inputTokens: number;
  outputTokens: number;
  costMicroUsd: number;
  measurement: "exact" | "estimated";
  estimatedBy?: string;
  budgetVersion: number;
}

export interface BudgetLedger {
  addBudget(input: z.input<typeof addBudgetInputSchema>): Promise<void>;
  currentVersion(taskId: string): Promise<number>;
  reserve(input: z.input<typeof reserveInputSchema>): Promise<BudgetReservation>;
  release(reservation: BudgetReservation): Promise<void>;
  settle(reservation: BudgetReservation, usage: z.input<typeof providerUsageSchema>): Promise<UsageEntry>;
  availableMicroUsd(taskId: string): Promise<number>;
  listUsage(taskId: string): Promise<readonly UsageEntry[]>;
}

export function createInMemoryBudgetLedger(): BudgetLedger {
  const budgets = new Map<string, { limitMicroUsd: number; budgetVersion: number }>();
  const reservations = new Map<string, BudgetReservation>();
  const settledUsage = new Map<string, UsageEntry>();

  return {
    async addBudget(rawInput) {
      const input = addBudgetInputSchema.parse(rawInput);
      const current = budgets.get(input.taskId);
      if (current && input.budgetVersion <= current.budgetVersion) {
        throw ledgerError("gateway_budget_version_stale", "Budget version must increase");
      }
      budgets.set(input.taskId, {
        limitMicroUsd: input.limitMicroUsd,
        budgetVersion: input.budgetVersion,
      });
    },
    async currentVersion(taskId) {
      const budget = budgets.get(taskId);
      if (!budget) throw ledgerError("gateway_budget_missing", "Task budget is not configured");
      return budget.budgetVersion;
    },
    async reserve(rawInput) {
      const input = reserveInputSchema.parse(rawInput);
      const key = reservationKey(input.taskId, input.requestId);
      const existing = reservations.get(key);
      if (existing) return { ...existing };

      const budget = budgets.get(input.taskId);
      if (!budget) throw ledgerError("gateway_budget_missing", "Task budget is not configured");
      if (input.budgetVersion !== budget.budgetVersion) {
        throw ledgerError("gateway_budget_version_stale", "Task budget version is stale");
      }
      const available = availableMicroUsd(input.taskId, budget, reservations, settledUsage);
      if (input.estimatedCostMicroUsd > available) {
        throw ledgerError("gateway_budget_exhausted", "Task budget is exhausted");
      }
      const reservation = {
        taskId: input.taskId,
        requestId: input.requestId,
        reservedMicroUsd: input.estimatedCostMicroUsd,
        budgetVersion: input.budgetVersion,
      };
      reservations.set(key, reservation);
      return { ...reservation };
    },
    async settle(reservation, rawUsage) {
      const usage = providerUsageSchema.parse(rawUsage);
      const key = reservationKey(reservation.taskId, reservation.requestId);
      const existing = settledUsage.get(key);
      if (existing) return { ...existing };
      const storedReservation = reservations.get(key);
      if (!storedReservation) throw ledgerError("gateway_budget_reservation_missing", "Budget reservation is missing");
      const entry: UsageEntry = {
        taskId: reservation.taskId,
        requestId: reservation.requestId,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        costMicroUsd: usage.costMicroUsd,
        measurement: usage.measurement,
        budgetVersion: reservation.budgetVersion,
        ...(usage.estimatedBy === undefined ? {} : { estimatedBy: usage.estimatedBy }),
      };
      settledUsage.set(key, entry);
      return { ...entry };
    },
    async release(reservation) {
      const key = reservationKey(reservation.taskId, reservation.requestId);
      if (!settledUsage.has(key)) reservations.delete(key);
    },
    async availableMicroUsd(taskId) {
      const budget = budgets.get(taskId);
      return budget ? availableMicroUsd(taskId, budget, reservations, settledUsage) : 0;
    },
    async listUsage(taskId) {
      return [...settledUsage.values()]
        .filter((entry) => entry.taskId === taskId)
        .sort((left, right) => left.requestId.localeCompare(right.requestId))
        .map((entry) => ({ ...entry }));
    },
  };
}

export function createSqliteBudgetLedger(database: GatewayDatabase): BudgetLedger {
  return {
    async addBudget(rawInput) {
      const input = addBudgetInputSchema.parse(rawInput);
      const current = database.queryOne(
        "SELECT budget_version FROM gateway_task_budgets WHERE task_id = ?",
        input.taskId,
      );
      if (current && input.budgetVersion <= Number(current.budget_version)) {
        throw ledgerError("gateway_budget_version_stale", "Budget version must increase");
      }
      database.execute(`
        INSERT INTO gateway_task_budgets (task_id, budget_version, limit_micro_usd, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(task_id) DO UPDATE SET
          budget_version = excluded.budget_version,
          limit_micro_usd = excluded.limit_micro_usd,
          updated_at = excluded.updated_at
      `, input.taskId, input.budgetVersion, input.limitMicroUsd, new Date().toISOString());
    },
    async currentVersion(taskId) {
      const row = database.queryOne(
        "SELECT budget_version FROM gateway_task_budgets WHERE task_id = ?",
        taskId,
      );
      if (!row) throw ledgerError("gateway_budget_missing", "Task budget is not configured");
      return Number(row.budget_version);
    },
    async reserve(rawInput) {
      const input = reserveInputSchema.parse(rawInput);
      return database.transaction(() => {
        const existing = database.queryOne(`
          SELECT task_id, request_id, reserved_micro_usd, budget_version
          FROM gateway_budget_reservations
          WHERE task_id = ? AND request_id = ?
        `, input.taskId, input.requestId);
        if (existing) return mapReservation(existing);

        const budget = database.queryOne(
          "SELECT budget_version, limit_micro_usd FROM gateway_task_budgets WHERE task_id = ?",
          input.taskId,
        );
        if (!budget) throw ledgerError("gateway_budget_missing", "Task budget is not configured");
        if (input.budgetVersion !== Number(budget.budget_version)) {
          throw ledgerError("gateway_budget_version_stale", "Task budget version is stale");
        }
        const settled = database.queryOne(
          "SELECT COALESCE(SUM(cost_micro_usd), 0) AS spent FROM gateway_budget_usage WHERE task_id = ?",
          input.taskId,
        );
        const reserved = database.queryOne(`
          SELECT COALESCE(SUM(r.reserved_micro_usd), 0) AS reserved
          FROM gateway_budget_reservations r
          LEFT JOIN gateway_budget_usage u ON u.task_id = r.task_id AND u.request_id = r.request_id
          WHERE r.task_id = ? AND u.request_id IS NULL
        `, input.taskId);
        const available = Number(budget.limit_micro_usd) - Number(settled?.spent) - Number(reserved?.reserved);
        if (input.estimatedCostMicroUsd > available) {
          throw ledgerError("gateway_budget_exhausted", "Task budget is exhausted");
        }
        database.execute(`
          INSERT INTO gateway_budget_reservations (
            task_id, request_id, reserved_micro_usd, budget_version, created_at
          ) VALUES (?, ?, ?, ?, ?)
        `, input.taskId, input.requestId, input.estimatedCostMicroUsd, input.budgetVersion, new Date().toISOString());
        return {
          taskId: input.taskId,
          requestId: input.requestId,
          reservedMicroUsd: input.estimatedCostMicroUsd,
          budgetVersion: input.budgetVersion,
        };
      });
    },
    async release(reservation) {
      const settled = database.queryOne(`
        SELECT 1 AS settled FROM gateway_budget_usage WHERE task_id = ? AND request_id = ?
      `, reservation.taskId, reservation.requestId);
      if (settled) return;
      database.execute(
        "DELETE FROM gateway_budget_reservations WHERE task_id = ? AND request_id = ?",
        reservation.taskId,
        reservation.requestId,
      );
    },
    async settle(reservation, rawUsage) {
      const usage = providerUsageSchema.parse(rawUsage);
      return database.transaction(() => {
        const existing = database.queryOne(`
          SELECT task_id, request_id, input_tokens, output_tokens, cost_micro_usd,
            measurement, estimated_by, budget_version
          FROM gateway_budget_usage
          WHERE task_id = ? AND request_id = ?
        `, reservation.taskId, reservation.requestId);
        if (existing) return mapUsage(existing);
        database.execute(`
          INSERT INTO gateway_budget_usage (
            task_id, request_id, input_tokens, output_tokens, cost_micro_usd,
            measurement, estimated_by, budget_version, settled_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        reservation.taskId,
        reservation.requestId,
        usage.inputTokens,
        usage.outputTokens,
        usage.costMicroUsd,
        usage.measurement,
        usage.estimatedBy ?? null,
        reservation.budgetVersion,
        new Date().toISOString(),
        );
        return {
          taskId: reservation.taskId,
          requestId: reservation.requestId,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costMicroUsd: usage.costMicroUsd,
          measurement: usage.measurement,
          budgetVersion: reservation.budgetVersion,
          ...(usage.estimatedBy === undefined ? {} : { estimatedBy: usage.estimatedBy }),
        };
      });
    },
    async availableMicroUsd(taskId) {
      const budget = database.queryOne(
        "SELECT limit_micro_usd FROM gateway_task_budgets WHERE task_id = ?",
        taskId,
      );
      if (!budget) return 0;
      const spent = database.queryOne(
        "SELECT COALESCE(SUM(cost_micro_usd), 0) AS amount FROM gateway_budget_usage WHERE task_id = ?",
        taskId,
      );
      const reserved = database.queryOne(`
        SELECT COALESCE(SUM(r.reserved_micro_usd), 0) AS amount
        FROM gateway_budget_reservations r
        LEFT JOIN gateway_budget_usage u ON u.task_id = r.task_id AND u.request_id = r.request_id
        WHERE r.task_id = ? AND u.request_id IS NULL
      `, taskId);
      return Number(budget.limit_micro_usd) - Number(spent?.amount) - Number(reserved?.amount);
    },
    async listUsage(taskId) {
      return database.queryAll(`
        SELECT task_id, request_id, input_tokens, output_tokens, cost_micro_usd,
          measurement, estimated_by, budget_version
        FROM gateway_budget_usage
        WHERE task_id = ?
        ORDER BY request_id
      `, taskId).map(mapUsage);
    },
  };
}

function mapReservation(row: Record<string, unknown>): BudgetReservation {
  return {
    taskId: String(row.task_id),
    requestId: String(row.request_id),
    reservedMicroUsd: Number(row.reserved_micro_usd),
    budgetVersion: Number(row.budget_version),
  };
}

function mapUsage(row: Record<string, unknown>): UsageEntry {
  return {
    taskId: String(row.task_id),
    requestId: String(row.request_id),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    costMicroUsd: Number(row.cost_micro_usd),
    measurement: String(row.measurement) as UsageEntry["measurement"],
    budgetVersion: Number(row.budget_version),
    ...(row.estimated_by === null ? {} : { estimatedBy: String(row.estimated_by) }),
  };
}

function availableMicroUsd(
  taskId: string,
  budget: { limitMicroUsd: number },
  reservations: Map<string, BudgetReservation>,
  settledUsage: Map<string, UsageEntry>,
): number {
  const reserved = [...reservations.values()]
    .filter((entry) => entry.taskId === taskId && !settledUsage.has(reservationKey(taskId, entry.requestId)))
    .reduce((sum, entry) => sum + entry.reservedMicroUsd, 0);
  const spent = [...settledUsage.values()]
    .filter((entry) => entry.taskId === taskId)
    .reduce((sum, entry) => sum + entry.costMicroUsd, 0);
  return budget.limitMicroUsd - spent - reserved;
}

function reservationKey(taskId: string, requestId: string): string {
  return `${taskId}\u0000${requestId}`;
}

function ledgerError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}
