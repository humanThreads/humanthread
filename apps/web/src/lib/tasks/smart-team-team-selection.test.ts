import { describe, expect, it } from "vitest";
import { selectExecutingTeams } from "./smart-team-team-selection";

const granted = ["teamA", "teamB"];

describe("多团队会话的执行团队选择", () => {
  it("会话 @ 了团队时，用 @ 的团队执行（可能多个）", () => {
    expect(selectExecutingTeams({ grantedTeamIds: granted, mentionedTeamIds: ["teamA"] }))
      .toEqual(["teamA"]);
  });

  it("同时 @ 开发与测试两个团队时两个都参与", () => {
    expect(selectExecutingTeams({ grantedTeamIds: granted, mentionedTeamIds: ["teamA", "teamB"] }))
      .toEqual(["teamA", "teamB"]);
  });

  it("没 @ 团队时回退到项目授权团队", () => {
    expect(selectExecutingTeams({ grantedTeamIds: granted, mentionedTeamIds: [] }))
      .toEqual(["teamA"]);
  });

  it("@ 了未授权的团队时不采用，回退授权团队", () => {
    expect(selectExecutingTeams({ grantedTeamIds: granted, mentionedTeamIds: ["teamX"] }))
      .toEqual(["teamA"]);
  });

  it("@ 的团队里部分授权时只采用已授权的那部分", () => {
    expect(selectExecutingTeams({ grantedTeamIds: granted, mentionedTeamIds: ["teamA", "teamX"] }))
      .toEqual(["teamA"]);
  });

  it("没有任何授权团队时返回空", () => {
    expect(selectExecutingTeams({ grantedTeamIds: [], mentionedTeamIds: ["teamA"] })).toEqual([]);
  });

  it("@ 团队去重保序", () => {
    expect(selectExecutingTeams({ grantedTeamIds: granted, mentionedTeamIds: ["teamB", "teamA", "teamB"] }))
      .toEqual(["teamB", "teamA"]);
  });
});
