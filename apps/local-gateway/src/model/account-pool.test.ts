import { describe, expect, it } from "vitest";
import { orderAccountCandidates, selectAccount, type UpstreamAccount } from "./account-pool";

const account = (overrides: Partial<UpstreamAccount>): UpstreamAccount => ({
  id: "a1", provider: "openai", models: ["gpt-5"], priority: 0, weight: 1,
  maxConcurrency: 4, inFlight: 0, status: "active", ...overrides,
});
const now = new Date("2026-11-23T10:00:00.000Z");

describe("本地网关账号池选择", () => {
  it("按优先级优先，同级按权重候选，粘性账号置顶", () => {
    const low = account({ id: "low", priority: 1, weight: 100 });
    const high = account({ id: "high", priority: 3, weight: 1 });
    const sticky = account({ id: "sticky", priority: 3, weight: 1 });
    const result = orderAccountCandidates([low, high, sticky], { model: "gpt-5", now, stickyAccountId: "sticky", random: () => 0.5 });
    expect(result.candidates.map((item) => item.id)).toEqual(["sticky", "high", "low"]);
    expect(selectAccount([low, high], { model: "gpt-5", now, random: () => 0 })).toMatchObject({ id: "high" });
  });

  it("排除禁用、模型不支持、冷却、并发满和零权重账号", () => {
    const result = orderAccountCandidates([
      account({ id: "ok" }),
      account({ id: "disabled", status: "disabled" }),
      account({ id: "model", models: ["claude"] }),
      account({ id: "cool", cooldownUntil: "2026-11-23T10:05:00.000Z" }),
      account({ id: "full", inFlight: 4 }),
      account({ id: "zero", weight: 0 }),
    ], { model: "gpt-5", now, random: () => 0 });
    expect(result.candidates.map((item) => item.id)).toEqual(["ok"]);
    expect(new Set(result.excluded.map((item) => item.reason))).toEqual(new Set(["disabled", "model_unsupported", "cooldown", "concurrency_full", "zero_weight"]));
  });

  it("冷却中的粘性账号保留为最后兜底，但不会优先使用", () => {
    const result = orderAccountCandidates([
      account({ id: "fresh", priority: 2 }),
      account({ id: "sticky", priority: 2, cooldownUntil: "2026-11-23T10:05:00.000Z" }),
    ], { model: "gpt-5", now, stickyAccountId: "sticky", random: () => 0 });
    expect(result.candidates.map((item) => item.id)).toEqual(["fresh", "sticky"]);
  });

  it("全部不可用时显式返回空，不静默选择坏账号", () => {
    expect(selectAccount([account({ id: "x", status: "disabled" })], { model: "gpt-5", now })).toBeNull();
  });
});
