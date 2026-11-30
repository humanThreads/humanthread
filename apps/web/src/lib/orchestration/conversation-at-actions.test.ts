import { describe, expect, it } from "vitest";
import { resolveAtActions } from "./conversation-at-actions";

describe("@ 驱动的会话关联动作", () => {
  it("@任务时建立会话与任务的关联", () => {
    const actions = resolveAtActions({ tasks: [{ id: "t1", name: "任务一", shortId: "HT10010" }] });
    expect(actions.linkTaskIds).toEqual(["t1"]);
    expect(actions.joinTeamIds).toEqual([]);
  });

  it("@团队时把该团队全部智能成员拉入会话", () => {
    const actions = resolveAtActions({ teams: [{ id: "team1", name: "开发团队" }] });
    expect(actions.joinTeamIds).toEqual(["team1"]);
    expect(actions.linkTaskIds).toEqual([]);
  });

  it("同时 @ 任务与团队时两类动作都执行", () => {
    const actions = resolveAtActions({
      tasks: [{ id: "t1", name: "任务一", shortId: "HT10010" }],
      teams: [{ id: "team1", name: "开发团队" }],
    });
    expect(actions.linkTaskIds).toEqual(["t1"]);
    expect(actions.joinTeamIds).toEqual(["team1"]);
  });

  it("多个团队可共存（开发 + 测试）", () => {
    const actions = resolveAtActions({ teams: [{ id: "dev", name: "开发团队" }, { id: "qa", name: "测试团队" }] });
    expect(actions.joinTeamIds).toEqual(["dev", "qa"]);
  });

  it("多个任务可共存（关联任务 + 相关任务）", () => {
    const actions = resolveAtActions({ tasks: [{ id: "t1", name: "任务一", shortId: "HT10010" }, { id: "t2", name: "任务二", shortId: "HT10011" }] });
    expect(actions.linkTaskIds).toEqual(["t1", "t2"]);
  });

  it("重复 @ 同一对象时去重", () => {
    const actions = resolveAtActions({
      tasks: [{ id: "t1", name: "任务一", shortId: "HT10010" }, { id: "t1", name: "任务一", shortId: "HT10010" }],
      teams: [{ id: "dev", name: "开发" }, { id: "dev", name: "开发" }],
    });
    expect(actions.linkTaskIds).toEqual(["t1"]);
    expect(actions.joinTeamIds).toEqual(["dev"]);
  });

  it("没有 @ 任何对象时不产生动作", () => {
    const actions = resolveAtActions({});
    expect(actions.linkTaskIds).toEqual([]);
    expect(actions.joinTeamIds).toEqual([]);
  });
});
