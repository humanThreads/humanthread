// 回填空间组织架构：每个空间一个默认团队，项目、公司成员、执行配置归入其中。
//
// 约束：
// - 幂等：以 (spaceId,parentId,name) 与 (teamId,subjectType,subjectKey) 去重，可重复执行
// - 只做 INSERT/UPDATE，不删除任何既有行
// - 不触碰遗留 Team 与 Project.teamId
//
// 用法：DATABASE_URL=... node scripts/backfill-space-team-organization.mjs [--apply]
// 默认 dry-run，只打印计划不写库。
import { createHash } from "node:crypto";
import mysql from "mysql2/promise";

const md5 = (parts) => createHash("md5").update(parts.join("\0")).digest("hex");
const teamId = (spaceId, parentId, name) => md5(["humanthread.space-team", spaceId, parentId ?? "", name]);
const subjectKey = (type, id) => createHash("md5").update(`humanthread.smart-team.${type}\0${id}`).digest("hex");
const membershipId = (tid, type, id) => md5(["humanthread.space-team-membership", tid, type, id]);

export function defaultTeamName(space) {
  const label = (space.name ?? "").trim() || space.id;
  return label.endsWith("团队") ? label : `${label} 团队`;
}

/** 计划完全由输入数据推导，便于在不连库的情况下测试。 */
export function planBackfill(input) {
  const operations = [];
  for (const space of input.spaces) {
    const name = defaultTeamName(space);
    const id = teamId(space.id, null, name);
    const path = `/${id}/`;
    operations.push({ type: "team", spaceId: space.id, id, name, path, depth: 0 });
    for (const project of input.projects.filter((p) => p.spaceKey === space.id && !p.spaceTeamId)) {
      operations.push({ type: "project", spaceId: space.id, projectId: project.id, teamId: id });
    }
    for (const human of input.humans.filter((h) => h.spaceKey === space.id)) {
      operations.push({ type: "membership", spaceId: space.id, teamId: id, id: membershipId(id, "human", human.userId), subjectType: "human", subjectKey: subjectKey("human", human.userId), subjectId: human.userId });
    }
    for (const agent of input.agents.filter((a) => a.spaceKey === space.id)) {
      operations.push({ type: "membership", spaceId: space.id, teamId: id, id: membershipId(id, "agent", agent.id), subjectType: "agent", subjectKey: subjectKey("agent", agent.id), subjectId: agent.id });
    }
  }
  return {
    teams: operations.filter((o) => o.type === "team").length,
    projects: operations.filter((o) => o.type === "project").length,
    memberships: operations.filter((o) => o.type === "membership").length,
    operations,
  };
}

async function loadInput(connection) {
  const [spaces] = await connection.query("SELECT id, name, companyId, ownerUserId FROM Space WHERE status = 'active'");
  // 空间键必须是 Space.id：SpaceTeam.spaceId 存的就是它。原先用
  // COALESCE(companyId, spaceId) 会让公司项目得到 company_1，永远对不上。
  const [projects] = await connection.query(
    "SELECT id, spaceId AS spaceKey, spaceTeamId FROM Project WHERE spaceId IS NOT NULL",
  );
  const [companyMembers] = await connection.query(
    "SELECT cm.userId, s.id AS spaceKey FROM CompanyMember cm JOIN Space s ON s.companyId = cm.companyId WHERE cm.status = 'active'",
  );
  const [agents] = await connection.query("SELECT id, spaceId AS spaceKey FROM AgentProfile WHERE status = 'active'");
  const [owners] = await connection.query("SELECT ownerUserId AS userId, id AS spaceKey FROM Space WHERE ownerUserId IS NOT NULL AND status = 'active'");
  const humans = [...companyMembers];
  for (const owner of owners) {
    if (!humans.some((h) => h.spaceKey === owner.spaceKey && h.userId === owner.userId)) humans.push(owner);
  }
  return { spaces, projects, humans, agents };
}

export async function runBackfill({ connection, apply }) {
  const input = await loadInput(connection);
  const plan = planBackfill(input);
  if (!apply) return { applied: false, plan: { teams: plan.teams, projects: plan.projects, memberships: plan.memberships } };

  for (const op of plan.operations) {
    if (op.type === "team") {
      await connection.query(
        "INSERT INTO SpaceTeam (id, spaceId, parentId, name, path, depth, status, createdAt, updatedAt) VALUES (?, ?, NULL, ?, ?, 0, 'active', NOW(3), NOW(3)) ON DUPLICATE KEY UPDATE updatedAt = VALUES(updatedAt)",
        [op.id, op.spaceId, op.name, op.path],
      );
    } else if (op.type === "project") {
      // 只回填空值，已有归属的项目不覆盖。
      await connection.query("UPDATE Project SET spaceTeamId = ? WHERE id = ? AND spaceTeamId IS NULL", [op.teamId, op.projectId]);
    } else {
      await connection.query(
        "INSERT INTO SpaceTeamMembership (id, spaceId, teamId, subjectType, subjectKey, subjectId, role, status, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, 'member', 'active', NOW(3), NOW(3)) ON DUPLICATE KEY UPDATE updatedAt = VALUES(updatedAt)",
        [op.id, op.spaceId, op.teamId, op.subjectType, op.subjectKey, op.subjectId],
      );
    }
  }
  return { applied: true, plan: { teams: plan.teams, projects: plan.projects, memberships: plan.memberships } };
}

if (process.argv[1] && process.argv[1].endsWith("backfill-space-team-organization.mjs")) {
  const apply = process.argv.includes("--apply");
  const connection = await mysql.createConnection(process.env.DATABASE_URL);
  try {
    const result = await runBackfill({ connection, apply });
    console.log(JSON.stringify(result));
  } finally {
    await connection.end();
  }
}
