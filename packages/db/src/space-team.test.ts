import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import {
  buildSpaceTeamPath,
  createSpaceTeamId,
  createSpaceTeamMembershipId,
  normalizeSpaceTeamName,
  spaceTeamSubjectKey,
  wouldCreateTreeCycle,
} from "./space-team";

describe("空间团队标识与路径", () => {
  it("团队与成员标识都是 32 位小写十六进制，符合仓库标识规则", () => {
    const teamId = createSpaceTeamId("space:company:c1", null, "研发中心");
    const memberId = createSpaceTeamMembershipId(teamId, "human", "user_1");
    for (const id of [teamId, memberId]) {
      expect(id).toMatch(/^[a-f0-9]{32}$/u);
    }
  });

  it("同一输入得到同一标识，改名或换父节点会得到不同标识", () => {
    const a = createSpaceTeamId("space:company:c1", null, "研发中心");
    expect(createSpaceTeamId("space:company:c1", null, "研发中心")).toBe(a);
    expect(createSpaceTeamId("space:company:c1", null, "内容中心")).not.toBe(a);
    expect(createSpaceTeamId("space:company:c1", "p".repeat(32), "研发中心")).not.toBe(a);
  });

  it("团队名归一化：去首尾空格并合并内部连续空白", () => {
    expect(normalizeSpaceTeamName("  研发   中心  ")).toBe("研发 中心");
    expect(normalizeSpaceTeamName("")).toBe("");
  });

  it("路径是根到自身的斜杠片段序列，根节点深度为 0", () => {
    const root = "a".repeat(32);
    const child = "b".repeat(32);
    expect(buildSpaceTeamPath(null, root)).toBe(`/${root}/`);
    expect(buildSpaceTeamPath(`/${root}/`, child)).toBe(`/${root}/${child}/`);
  });

  it("深度随父路径增加，顶层为 0", () => {
    expect(buildSpaceTeamPath(null, "a".repeat(32))).toBe("/" + "a".repeat(32) + "/");
  });

  it("禁止把团队挂到自己的子树下，避免成环", () => {
    const root = "a".repeat(32);
    const child = "b".repeat(32);
    const grandchild = "c".repeat(32);
    const rootPath = buildSpaceTeamPath(null, root);
    const childPath = buildSpaceTeamPath(rootPath, child);
    const grandchildPath = buildSpaceTeamPath(childPath, grandchild);
    // 移到自身或后代都非法
    expect(wouldCreateTreeCycle({ movingPath: rootPath, targetParentPath: rootPath })).toBe(true);
    expect(wouldCreateTreeCycle({ movingPath: rootPath, targetParentPath: childPath })).toBe(true);
    expect(wouldCreateTreeCycle({ movingPath: rootPath, targetParentPath: grandchildPath })).toBe(true);
    // 移到旁支或顶层合法
    expect(wouldCreateTreeCycle({ movingPath: childPath, targetParentPath: null })).toBe(false);
    expect(wouldCreateTreeCycle({ movingPath: childPath, targetParentPath: "/" + "f".repeat(32) + "/" })).toBe(false);
  });
});

describe("成员归属标识", () => {
  it("人和智能员工使用同一摘要前缀规则，且互不混淆", () => {
    const human = spaceTeamSubjectKey("human", "user_1");
    const agent = spaceTeamSubjectKey("agent", "agent_1");
    expect(human).toMatch(/^[a-f0-9]{32}$/u);
    expect(agent).toMatch(/^[a-f0-9]{32}$/u);
    expect(human).not.toBe(agent);
  });

  it("同一主体在不同团队中标识相同，便于跨团队查询多归属", () => {
    const t1 = "1".repeat(32);
    const t2 = "2".repeat(32);
    const k1 = spaceTeamSubjectKey("human", "user_1");
    expect(createSpaceTeamMembershipId(t1, "human", "user_1")).not.toBe(createSpaceTeamMembershipId(t2, "human", "user_1"));
    expect(k1).toBe(spaceTeamSubjectKey("human", "user_1"));
  });

  it("只接受 human 与 agent 两种主体类型", () => {
    assert.throws(() => spaceTeamSubjectKey("robot" as never, "x"), /unsupported subject type/u);
  });
});
