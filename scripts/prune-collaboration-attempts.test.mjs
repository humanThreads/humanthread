import assert from "node:assert/strict";
import test from "node:test";
import { planAttemptPrune } from "./prune-collaboration-attempts.mjs";

const rows = [
  { id: "a1", status: "superseded", requestId: "r1", createdAt: "2026-11-24T10:00:00.000Z" },
  { id: "a2", status: "failed", requestId: "r1", createdAt: "2026-11-25T10:00:00.000Z" },
  { id: "a3", status: "succeeded", requestId: "r1", createdAt: "2026-11-25T11:00:00.000Z" },
  { id: "a4", status: "superseded", requestId: "r2", createdAt: "2026-11-25T12:00:00.000Z" },
  { id: "a5", status: "active", requestId: "r2", createdAt: "2026-11-25T13:00:00.000Z" },
];

test("只清理终态尝试，active 一律保留", () => {
  const plan = planAttemptPrune({ rows, keepPerRequest: 1 });
  const ids = plan.remove.map((row) => row.id).sort();
  // r1 保留最近的 a3，清理 a1、a2；r2 只保留 a4（a5 是 active）。
  assert.deepEqual(ids, ["a1", "a2"]);
  assert.ok(!ids.includes("a5"), "active 尝试不能被清理");
});

test("每个请求至少保留最近的一条终态记录", () => {
  const plan = planAttemptPrune({ rows, keepPerRequest: 1 });
  const keptForR1 = plan.keep.filter((row) => row.requestId === "r1").map((row) => row.id);
  assert.deepEqual(keptForR1, ["a3"]);
  const keptForR2 = plan.keep.filter((row) => row.requestId === "r2").map((row) => row.id).sort();
  // r2 的 a4 是终态保留，a5 是 active 始终保留。
  assert.deepEqual(keptForR2, ["a4", "a5"]);
});

test("keepPerRequest 可调整：每请求保留 2 条时只清最早的一条", () => {
  const plan = planAttemptPrune({ rows, keepPerRequest: 2 });
  // r1 有 a1/a2/a3 三条终态，保留最近的 a2、a3，清理最早的 a1。
  assert.deepEqual(plan.remove.map((row) => row.id), ["a1"]);
});

test("空输入是安全的", () => {
  const plan = planAttemptPrune({ rows: [], keepPerRequest: 1 });
  assert.deepEqual(plan.remove, []);
  assert.deepEqual(plan.keep, []);
});

test("失败尝试与成功尝试都按时间保留最新", () => {
  const mixed = [
    { id: "f1", status: "failed", requestId: "r9", createdAt: "2026-11-20T00:00:00.000Z" },
    { id: "s1", status: "succeeded", requestId: "r9", createdAt: "2026-11-21T00:00:00.000Z" },
  ];
  const plan = planAttemptPrune({ rows: mixed, keepPerRequest: 1 });
  assert.deepEqual(plan.remove.map((row) => row.id), ["f1"]);
  assert.deepEqual(plan.keep.map((row) => row.id), ["s1"]);
});

test("按时间清理：只删早于阈值的终态尝试", () => {
  const now = Date.parse("2026-11-26T00:00:00.000Z");
  const old = [
    { id: "old1", status: "superseded", requestId: "r1", createdAt: "2026-11-20T00:00:00.000Z" },
    { id: "old2", status: "failed", requestId: "r2", createdAt: "2026-11-21T00:00:00.000Z" },
    { id: "new1", status: "succeeded", requestId: "r3", createdAt: "2026-11-25T00:00:00.000Z" },
    { id: "active1", status: "active", requestId: "r4", createdAt: "2026-11-01T00:00:00.000Z" },
  ];
  const plan = planAttemptPrune({ rows: old, olderThanMs: 3 * 24 * 60 * 60_000, now });
  assert.deepEqual(plan.remove.map((row) => row.id).sort(), ["old1", "old2"]);
  // active 无论多老都不清理。
  assert.ok(plan.keep.some((row) => row.id === "active1"));
  assert.ok(plan.keep.some((row) => row.id === "new1"));
});
