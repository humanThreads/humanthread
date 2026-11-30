#!/usr/bin/env node
/**
 * 写入插件市场目录种子（幂等）。
 *
 * 背景：MARKETPLACE_PLUGIN_SEEDS 早就有 11 条，但 seedMarketplacePlugins()
 * 从未被任何启动流程或脚本调用，线上 MarketplacePlugin 一直是 0 条，
 * 市场页显示「没有可显示的插件」。
 *
 * 用法：
 *   DATABASE_URL=... node scripts/seed-marketplace.mjs           # dry-run
 *   DATABASE_URL=... node scripts/seed-marketplace.mjs --apply   # 写入
 */

export const CATALOG_KIND_LABELS = {
  runtime_dependency: "基础依赖",
  business_scenario: "业务场景插件",
};

async function main() {
  const apply = process.argv.includes("--apply");
  const mysql = (await import("mysql2/promise")).default;
  const { createHash } = await import("node:crypto");
  // 目录清单内联在此：直接 import 源码模块会因 ts 扩展名与 prisma 依赖失败。
  // 与 packages/db/src/marketplace-seed.ts 的 MARKETPLACE_PLUGIN_SEEDS 保持一致。
  const MARKETPLACE_PLUGIN_SEEDS = [
    { name: "webdev-cli", version: "0.0.8", publisher: "HumanThread", license: "MIT", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
    { name: "webdav", version: "5.11.0", publisher: "perry-mitchell", license: "MIT", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
    { name: "simple-git", version: "4.0.2", publisher: "Steve King", license: "MIT", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
    { name: "playwright-core", version: "1.65.0", publisher: "Microsoft", license: "Apache-2.0", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
    { name: "sharp", version: "0.35.5", publisher: "Lovell Fuller", license: "Apache-2.0", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
    { name: "@modelcontextprotocol/sdk", version: "1.32.2", publisher: "Model Context Protocol", license: "MIT", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
    { name: "yaml", version: "2.9.1", publisher: "Eemeli Aro", license: "ISC", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
    { name: "fast-glob", version: "3.3.3", publisher: "Denis Malinochkin", license: "MIT", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
    { name: "dockerode", version: "5.0.1", publisher: "Dockerode", license: "Apache-2.0", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
    { name: "@openai/codex", version: "0.167.1", publisher: "OpenAI", license: "Apache-2.0", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
    { name: "@deepseek-ai/dsh", version: "0.2.2-rc.1", publisher: "DeepSeek", license: "MIT", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
  ];
  const seedId = (name, version) => createHash("md5").update(`marketplace-plugin\0${name}\0${version}`).digest("hex");
  const connection = await mysql.createConnection(process.env.DATABASE_URL);
  try {
    const [rows] = await connection.query("SELECT COUNT(*) AS c FROM MarketplacePlugin");
    process.stdout.write(`当前市场目录 ${rows[0].c} 条，种子 ${MARKETPLACE_PLUGIN_SEEDS.length} 条\n`);
    for (const plugin of MARKETPLACE_PLUGIN_SEEDS) {
      process.stdout.write(`  ${plugin.name}@${plugin.version} [${CATALOG_KIND_LABELS[plugin.catalogKind] ?? plugin.catalogKind}]\n`);
    }
    if (!apply) {
      process.stdout.write("dry-run：未写入。加 --apply 执行。\n");
      return;
    }
    for (const plugin of MARKETPLACE_PLUGIN_SEEDS) {
      await connection.query(
        `INSERT INTO MarketplacePlugin (id, name, version, publisher, license, source, trust, compatibility, catalogKind, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3), NOW(3))
         ON DUPLICATE KEY UPDATE publisher=VALUES(publisher), license=VALUES(license),
           compatibility=VALUES(compatibility), catalogKind=VALUES(catalogKind), revokedAt=NULL`,
        [seedId(plugin.name, plugin.version), plugin.name, plugin.version,
         plugin.publisher, plugin.license, plugin.source, plugin.trust, plugin.compatibility, plugin.catalogKind],
      );
    }
    const [after] = await connection.query("SELECT COUNT(*) AS c FROM MarketplacePlugin");
    process.stdout.write(`写入完成：市场目录 ${after[0].c} 条\n`);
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
