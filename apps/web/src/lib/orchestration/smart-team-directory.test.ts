import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { smartTeamIdentityDigest } from "@humanthread/db";
import { listAccessibleSmartTeams } from "./smart-team-directory";

const projects = [
  { id: "p1", name: "隔离支付项目" },
  { id: "p2", name: "订单项目" },
];

function dbWith(rows: unknown[]) {
  const seen: unknown[] = [];
  return {
    seen,
    db: {
      smartTeamDefinitionRecord: {
        findMany: async (args: { where: { projectDigest: { in: string[] } } }) => {
          seen.push(args.where);
          return rows;
        },
      },
    },
  };
}

describe("智能团队一级入口的团队清单", () => {
  it("按可读项目的摘要列出团队，并带出项目名与已发布版本", async () => {
    const { db } = dbWith([
      { id: "t1", projectDigest: smartTeamIdentityDigest("project", "p1"), draft: { name: "SaaS 研发团队" }, draftRevision: 3, publishedVersion: 2 },
      { id: "t2", projectDigest: smartTeamIdentityDigest("project", "p2"), draft: { name: "电商运营团队" }, draftRevision: 1, publishedVersion: 0 },
    ]);
    expect(await listAccessibleSmartTeams({ projects, db: db as never })).toEqual([
      { id: "t1", name: "SaaS 研发团队", projectId: "p1", projectName: "隔离支付项目", publishedVersion: 2, revision: 3 },
      { id: "t2", name: "电商运营团队", projectId: "p2", projectName: "订单项目", publishedVersion: 0, revision: 1 },
    ]);
  });

  it("只查询调用方已确认可读的项目摘要，不跨界列出其他项目的团队", async () => {
    const { db, seen } = dbWith([]);
    await listAccessibleSmartTeams({ projects, db: db as never });
    const digests = (seen[0] as { projectDigest: { in: string[] } }).projectDigest.in;
    expect(new Set(digests)).toEqual(new Set([
      smartTeamIdentityDigest("project", "p1"),
      smartTeamIdentityDigest("project", "p2"),
    ]));
  });

  it("没有可读项目时不发起查询；没有名称的草稿不作为入口", async () => {
    const { db, seen } = dbWith([{ id: "t9", projectDigest: smartTeamIdentityDigest("project", "p1"), draft: { name: "   " }, draftRevision: 1, publishedVersion: 0 }]);
    expect(await listAccessibleSmartTeams({ projects: [], db: db as never })).toEqual([]);
    expect(seen).toHaveLength(0);
    assert.deepEqual(await listAccessibleSmartTeams({ projects, db: db as never }), []);
  });
});
