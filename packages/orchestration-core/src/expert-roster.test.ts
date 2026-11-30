import { describe, expect, it } from "vitest";
import {
  assignRosterCapability,
  assignRosterMember,
  createExpertRosterFromTemplate,
  ExpertRosterError,
  listExpertRosterTemplates,
  publishRosterVersion,
  resolveRosterReadiness,
  unassignRosterCapability,
  unassignRosterMember,
  validateRosterDefinition,
  type ExpertTeamRosterDefinition,
} from "./expert-roster";

const digest = (char: string) => char.repeat(32);
const roster = (): ExpertTeamRosterDefinition => ({
  name: "指标分析小组",
  roles: [
    { key: "owner", name: "负责人", kind: "human", memberIds: ["user_1"], capabilityVersionDigests: [] },
    { key: "analyst", name: "数据分析专家", kind: "expert", memberIds: [], capabilityVersionDigests: [digest("c")] },
  ],
  acceptance: { mode: "human", humanRoleKeys: ["owner"], evidenceKeys: ["analysis-report"] },
});

describe("专家团队名册", () => {
  it("行业模板提供推荐岗位、问题与证据清单", () => {
    const templates = listExpertRosterTemplates();
    expect(templates).toHaveLength(6);
    for (const template of templates) {
      expect(template.recommendedRoles.length).toBeGreaterThan(0);
      expect(template.questions.length).toBeGreaterThan(0);
      expect(template.evidenceKeys.length).toBeGreaterThan(0);
    }
    const saas = createExpertRosterFromTemplate("saas", { name: "SaaS 研发名册", sourceSmartTeamDefinitionDigest: digest("a") });
    expect(saas.name).toBe("SaaS 研发名册");
    expect(saas.roles.some((role) => role.key === "owner" && role.kind === "human")).toBe(true);
    expect(saas.acceptance.humanRoleKeys).toContain("owner");
    expect(saas.sourceSmartTeamDefinitionDigest).toBe(digest("a"));
    expect(validateRosterDefinition(saas)).toEqual([]);
  });

  it("拒绝重复岗位、未知验收岗位、错误门禁角色与重复证据", () => {
    const invalid = roster();
    invalid.name = "";
    invalid.roles.push({ ...invalid.roles[0]! });
    invalid.acceptance.humanRoleKeys = ["missing-owner"];
    invalid.acceptance.evidenceKeys = ["report", "report"];
    invalid.roles[1]!.capabilityVersionDigests = ["not-a-digest"];
    expect(validateRosterDefinition(invalid)).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "invalid_name" }),
      expect.objectContaining({ code: "duplicate_role", roleKey: "owner" }),
      expect.objectContaining({ code: "unknown_acceptance_role", roleKey: "missing-owner" }),
      expect.objectContaining({ code: "duplicate_evidence", key: "report" }),
      expect.objectContaining({ code: "invalid_capability_digest", roleKey: "analyst" }),
    ]));

    const wrongKind = roster();
    wrongKind.acceptance.humanRoleKeys = ["analyst"];
    expect(validateRosterDefinition(wrongKind)).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "acceptance_role_not_human", roleKey: "analyst" }),
    ]));
  });

  it("增减人类成员与专家能力，且保持不可变", () => {
    const base = roster();
    const withHuman = assignRosterMember(base, { roleKey: "owner", memberId: "user_2" });
    expect(withHuman.roles[0]!.memberIds).toEqual(["user_1", "user_2"]);
    expect(base.roles[0]!.memberIds).toEqual(["user_1"]);
    expect(assignRosterMember(withHuman, { roleKey: "owner", memberId: "user_2" }).roles[0]!.memberIds).toEqual(["user_1", "user_2"]);
    const removed = unassignRosterMember(withHuman, { roleKey: "owner", memberId: "user_1" });
    expect(removed.roles[0]!.memberIds).toEqual(["user_2"]);

    const withCapability = assignRosterCapability(base, { roleKey: "analyst", capabilityVersionDigest: digest("d") });
    expect(withCapability.roles[1]!.capabilityVersionDigests).toEqual([digest("c"), digest("d")]);
    expect(unassignRosterCapability(withCapability, { roleKey: "analyst", capabilityVersionDigest: digest("c") }).roles[1]!.capabilityVersionDigests).toEqual([digest("d")]);

    expect(() => assignRosterMember(base, { roleKey: "analyst", memberId: "user_3" })).toThrow(ExpertRosterError);
    expect(() => assignRosterCapability(base, { roleKey: "owner", capabilityVersionDigest: digest("e") })).toThrow(ExpertRosterError);
  });

  it("按人类成员、专家能力和验收门禁聚合就绪原因", () => {
    const empty = roster();
    empty.roles[0]!.memberIds = [];
    empty.roles[1]!.capabilityVersionDigests = [];
    const missing = resolveRosterReadiness(empty, { readyHumanIds: new Set(), capabilityReadiness: new Map() });
    expect(missing.ready).toBe(false);
    expect(missing.reasons).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "missing_human", roleKey: "owner" }),
      expect.objectContaining({ code: "missing_capability", roleKey: "analyst" }),
      expect.objectContaining({ code: "acceptance_role_missing", roleKey: "owner" }),
    ]));

    const ready = resolveRosterReadiness(roster(), {
      readyHumanIds: new Set(["user_1"]),
      capabilityReadiness: new Map([[digest("c"), { ready: true }]]),
    });
    expect(ready).toMatchObject({ ready: true, reasons: [] });

    const notReady = resolveRosterReadiness(roster(), {
      readyHumanIds: new Set(["user_1"]),
      capabilityReadiness: new Map([[digest("c"), { ready: false, reason: "model_site_missing" }]]),
    });
    expect(notReady.reasons).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "capability_not_ready", roleKey: "analyst", capabilityVersionDigest: digest("c") }),
    ]));

    const noEvidence = roster();
    noEvidence.acceptance.evidenceKeys = [];
    expect(resolveRosterReadiness(noEvidence, {
      readyHumanIds: new Set(["user_1"]),
      capabilityReadiness: new Map([[digest("c"), { ready: true }]]),
    }).reasons).toEqual(expect.arrayContaining([expect.objectContaining({ code: "missing_evidence" })]));
  });
  it("发布名册版本冻结快照并生成稳定摘要", () => {
    const first = publishRosterVersion({ rosterId: digest("a"), version: 1, definition: roster(), publishedAt: "2026-11-22T08:00:00.000Z" });
    const second = publishRosterVersion({ rosterId: digest("a"), version: 1, definition: roster(), publishedAt: "2026-11-22T08:00:00.000Z" });
    expect(first.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(first.checksum).toBe(second.checksum);
    const mutable = roster();
    const published = publishRosterVersion({ rosterId: digest("a"), version: 1, definition: mutable, publishedAt: "2026-11-22T08:00:00.000Z" });
    mutable.name = "被修改";
    expect(published.definition.name).toBe("指标分析小组");
    expect(() => publishRosterVersion({ rosterId: digest("a"), version: 0, definition: roster(), publishedAt: "2026-11-22T08:00:00.000Z" })).toThrow(ExpertRosterError);
  });

});
