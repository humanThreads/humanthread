import assert from "node:assert/strict";
import test from "node:test";
import { planAgentProfileDedupe } from "./dedupe-agent-profiles.mjs";

const rows = [
  { id: "a1", name: "文案智能体", model: null, createdAt: "2026-11-24T06:51:01.000Z" },
  { id: "a2", name: "文案智能体", model: "deepseek-v4.1-flash", createdAt: "2026-11-24T06:53:25.000Z" },
  { id: "b1", name: "视觉智能体", model: null, createdAt: "2026-11-24T06:51:01.000Z" },
  { id: "b2", name: "视觉智能体", model: null, createdAt: "2026-11-24T06:53:25.000Z" },
  { id: "c1", name: "唯一智能体", model: null, createdAt: "2026-11-24T06:51:01.000Z" },
];

test("同名保留有 model 配置的那条", () => {
  const plan = planAgentProfileDedupe({ rows, referencedIds: new Set() });
  const removed = plan.remove.map((row) => row.id);
  assert.ok(!removed.includes("a2"), "有 model 配置的不能被删");
  assert.ok(removed.includes("a1"));
});

test("都没有配置时保留最新的一条", () => {
  const plan = planAgentProfileDedupe({ rows, referencedIds: new Set() });
  const removed = plan.remove.map((row) => row.id);
  assert.ok(!removed.includes("b2"), "最新的应保留");
  assert.ok(removed.includes("b1"));
});

test("被引用的 profile 一律保留，绝不删除", () => {
  const plan = planAgentProfileDedupe({ rows, referencedIds: new Set(["a1"]) });
  const removed = plan.remove.map((row) => row.id);
  assert.ok(!removed.includes("a1"), "被引用必须保留");
  // a1 保留后，a2 作为重复项是否删除取决于策略：保留 a1 即可
  assert.ok(!removed.includes("c1"));
});

test("唯一名称不动", () => {
  const plan = planAgentProfileDedupe({ rows, referencedIds: new Set() });
  assert.deepEqual(plan.keep.filter((row) => row.name === "唯一智能体").map((row) => row.id), ["c1"]);
});

test("空输入安全", () => {
  const plan = planAgentProfileDedupe({ rows: [], referencedIds: new Set() });
  assert.deepEqual(plan.remove, []);
});
