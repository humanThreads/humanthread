#!/usr/bin/env node
/**
 * 清理重复的 AgentProfile（同名多条）。
 *
 * 重复来源：2026-11-24 有一次执行重复创建了 4 组同名 Profile，
 * 造成组织架构「未分组」被重复项塞满。
 *
 * 保留策略（按优先级）：
 * 1. 被引用的（团队快照 / AgentRun）一律保留
 * 2. 有 model 配置的优先保留（信息更多）
 * 3. 否则保留最新创建的一条
 *
 * 默认 dry-run，--apply 才删除。
 *
 * 用法：
 *   DATABASE_URL=... node scripts/dedupe-agent-profiles.mjs
 *   DATABASE_URL=... node scripts/dedupe-agent-profiles.mjs --apply
 */

export function planAgentProfileDedupe({ rows, referencedIds }) {
  const byName = new Map();
  for (const row of rows) {
    const name = String(row.name ?? "").trim();
    if (!name) continue;
    const list = byName.get(name) ?? [];
    list.push(row);
    byName.set(name, list);
  }
  const keep = [];
  const remove = [];
  for (const list of byName.values()) {
    if (list.length === 1) { keep.push(list[0]); continue; }
    // 稳定排序：被引用 > 有 model > 创建时间新
    const sorted = [...list].sort((left, right) => {
      const leftRef = referencedIds.has(left.id) ? 1 : 0;
      const rightRef = referencedIds.has(right.id) ? 1 : 0;
      if (leftRef !== rightRef) return rightRef - leftRef;
      const leftModel = typeof left.model === "string" && left.model.trim() ? 1 : 0;
      const rightModel = typeof right.model === "string" && right.model.trim() ? 1 : 0;
      if (leftModel !== rightModel) return rightModel - leftModel;
      return String(right.createdAt).localeCompare(String(left.createdAt));
    });
    keep.push(sorted[0]);
    remove.push(...sorted.slice(1));
  }
  return { keep, remove };
}

async function main() {
  const apply = process.argv.includes("--apply");
  const mysql = (await import("mysql2/promise")).default;
  const connection = await mysql.createConnection(process.env.DATABASE_URL);
  try {
    const [rows] = await connection.query(
      "SELECT id, spaceId, name, model, createdAt FROM AgentProfile ORDER BY name, createdAt",
    );
    // 引用来源：AgentRun 直接外键 + 团队快照里的 memberIds。
    const [runs] = await connection.query("SELECT DISTINCT agentProfileId FROM AgentRun WHERE agentProfileId IS NOT NULL");
    const referenced = new Set(runs.map((row) => row.agentProfileId));
    const [versions] = await connection.query("SELECT snapshot FROM SmartTeamVersionRecord");
    for (const version of versions) {
      const snapshot = typeof version.snapshot === "string" ? JSON.parse(version.snapshot) : version.snapshot;
      for (const role of snapshot?.roles ?? []) {
        for (const id of role.memberIds ?? []) referenced.add(id);
      }
    }
    const plan = planAgentProfileDedupe({ rows, referencedIds: referenced });
    process.stdout.write(`扫描 ${rows.length} 条 Profile：保留 ${plan.keep.length} 条，可清理 ${plan.remove.length} 条\n`);
    for (const row of plan.remove) {
      const marker = referenced.has(row.id) ? " [被引用!]" : "";
      process.stdout.write(`  待删 ${row.id} ${row.name} model=${row.model ?? "无"}${marker}\n`);
    }
    if (plan.remove.length === 0) return;
    if (!apply) { process.stdout.write("dry-run：未删除。加 --apply 执行。\n"); return; }
    const ids = plan.remove.map((row) => row.id);
    const [result] = await connection.query("DELETE FROM AgentProfile WHERE id IN (?)", [ids]);
    process.stdout.write(`已删除 ${result.affectedRows} 条重复 Profile\n`);
  } finally {
    await connection.end();
  }
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], "file:").href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
