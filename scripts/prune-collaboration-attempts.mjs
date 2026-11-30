#!/usr/bin/env node
/**
 * 清理协作执行尝试的历史记录。
 *
 * 只处理终态（succeeded / failed / superseded / cancelled）的尝试，
 * active 的尝试一律保留。默认每个请求保留最近 N 条，默认 dry-run。
 *
 * 用法：
 *   node scripts/prune-collaboration-attempts.mjs                # dry-run
 *   node scripts/prune-collaboration-attempts.mjs --apply        # 实际删除
 *   node scripts/prune-collaboration-attempts.mjs --keep 2       # 每请求保留 2 条
 */

const TERMINAL_STATUSES = new Set(["succeeded", "failed", "superseded", "cancelled"]);

export function planAttemptPrune({ rows, keepPerRequest = 1, olderThanMs, now = Date.now() }) {
  if (!Number.isInteger(keepPerRequest) || keepPerRequest < 1) {
    throw new RangeError("keepPerRequest must be a positive integer");
  }
  const byRequest = new Map();
  const keep = [];
  for (const row of rows) {
    if (!TERMINAL_STATUSES.has(row.status)) {
      keep.push(row);
      continue;
    }
    const list = byRequest.get(row.requestId) ?? [];
    list.push(row);
    byRequest.set(row.requestId, list);
  }
  const remove = [];
  if (Number.isFinite(olderThanMs)) {
    // 按时间清理模式：删除早于阈值的终态尝试，与「每请求保留几条」互斥使用。
    for (const list of byRequest.values()) {
      for (const row of list) {
        const created = Date.parse(String(row.createdAt));
        if (Number.isFinite(created) && now - created > olderThanMs) remove.push(row);
      }
    }
    const removeIds = new Set(remove.map((row) => row.id));
    return { keep: rows.filter((row) => !removeIds.has(row.id)), remove };
  }
  for (const list of byRequest.values()) {
    // 按创建时间倒序，最近的最先保留。
    const sorted = [...list].sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
    keep.push(...sorted.slice(0, keepPerRequest));
    remove.push(...sorted.slice(keepPerRequest));
  }
  return { keep, remove };
}

function parseArgs(argv) {
  const options = { apply: false, keepPerRequest: 1, olderThanMs: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--apply") options.apply = true;
    else if (arg === "--older-than-days") {
      const days = Number(argv[index + 1]);
      if (!Number.isFinite(days) || days < 0) throw new RangeError("--older-than-days requires a non-negative number");
      options.olderThanMs = days * 24 * 60 * 60_000;
      index += 1;
    }
    else if (arg === "--keep") {
      const value = Number(argv[index + 1]);
      if (!Number.isInteger(value) || value < 1) throw new RangeError("--keep requires a positive integer");
      options.keepPerRequest = value;
      index += 1;
    }
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const mysql = (await import("mysql2/promise")).default;
  const connection = await mysql.createConnection(process.env.DATABASE_URL);
  try {
    const [rows] = await connection.query(
      "SELECT id, status, requestId, createdAt FROM CollaborationAttemptRecord",
    );
    const plan = planAttemptPrune({
      rows,
      keepPerRequest: options.keepPerRequest,
      ...(options.olderThanMs === undefined ? {} : { olderThanMs: options.olderThanMs }),
    });
    process.stdout.write(`扫描 ${rows.length} 条尝试：保留 ${plan.keep.length} 条，可清理 ${plan.remove.length} 条\n`);
    const [orphanRows] = await connection.query(`
      SELECT r.id FROM CollaborationRequestRecord r
      WHERE NOT EXISTS (SELECT 1 FROM CollaborationAttemptRecord a WHERE a.requestId = r.id)
    `);
    process.stdout.write(`孤立协作请求（无任何尝试）：${orphanRows.length} 条\n`);
    if (!options.apply) {
      process.stdout.write("dry-run：未删除。加 --apply 执行删除。\n");
      return;
    }
    const ids = plan.remove.map((row) => row.id);
    if (ids.length > 0) {
      const [result] = await connection.query(
        "DELETE FROM CollaborationAttemptRecord WHERE id IN (?)",
        [ids],
      );
      process.stdout.write(`已删除 ${result.affectedRows} 条历史尝试\n`);
    }
    if (orphanRows.length > 0) {
      const orphanIds = orphanRows.map((row) => row.id);
      // 先清依赖行再删请求，避免外键约束失败。
      const [receipts] = await connection.query(
        "DELETE FROM CollaborationCommandReceiptRecord WHERE requestId IN (?)",
        [orphanIds],
      );
      const [removed] = await connection.query(
        "DELETE FROM CollaborationRequestRecord WHERE id IN (?)",
        [orphanIds],
      );
      process.stdout.write(`已回收 ${receipts.affectedRows} 条命令回执、${removed.affectedRows} 条孤立协作请求\n`);
    }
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
