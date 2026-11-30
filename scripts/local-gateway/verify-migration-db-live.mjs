#!/usr/bin/env node
/**
 * 迁移事件存储真实数据库回读校验（U12.2）。
 *
 * 默认只做参数说明并退出（待验证）；`--live` 时连接真实数据库，插入两条
 * 合成迁移事件（created/dispatched），用平台事件存储的真实查询与事件回放
 * 读回同一批次，最后删除本次插入的事件与聚合序列，不保留任何测试数据。
 *
 * 连接串优先使用 DATABASE_URL；否则由 HUMANTHREAD_TEST_DATABASE_* 组装，
 * 脚本不会打印连接串或凭据。
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const dbDist = join(repositoryRoot, "packages", "db", "dist");
const live = process.argv.includes("--live");
const unknown = process.argv.slice(2).filter((argument) => argument !== "--live");
if (unknown.length > 0) {
  process.stderr.write(`未知参数：${unknown.join(", ")}\n`);
  process.exit(2);
}
if (!live) {
  process.stdout.write("待验证：真实数据库迁移事件回读需要 --live 与数据库连接。\n");
  process.exit(0);
}

function databaseUrl() {
  const explicit = process.env.DATABASE_URL?.trim();
  if (explicit) return explicit;
  const host = process.env.HUMANTHREAD_TEST_DATABASE_HOST?.trim();
  const port = process.env.HUMANTHREAD_TEST_DATABASE_PORT?.trim();
  const name = process.env.HUMANTHREAD_TEST_DATABASE_NAME?.trim();
  const username = process.env.HUMANTHREAD_TEST_DATABASE_USERNAME?.trim();
  const password = process.env.HUMANTHREAD_TEST_DATABASE_PASSWORD?.trim();
  if (!host || !port || !name || !username || !password) {
    throw new Error("缺少 DATABASE_URL 或 HUMANTHREAD_TEST_DATABASE_* 测试数据库配置");
  }
  return `mysql://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${host}:${port}/${name}`;
}

const digest = (...parts) => createHash("md5").update(parts.join("\0")).digest("hex");
const AGGREGATE_TYPE = "gateway_migration_batch";

process.env.DATABASE_URL = databaseUrl();
const { prisma, listGatewayMigrationBatches, loadGatewayMigrationBatch } = await import(
  pathToFileURL(join(dbDist, "index.js")).href
);

const companyId = randomBytes(16).toString("hex");
const projectId = randomBytes(16).toString("hex");
const batchId = randomBytes(16).toString("hex");
const commandId = randomBytes(16).toString("hex");
const correlationId = digest("gateway-migration-company", companyId);
const actorDigest = digest("gateway-migration-actor", randomBytes(8).toString("hex"));
const now = new Date();
const manifest = {
  companyDigest: digest("gateway-company", companyId),
  projectDigest: digest("gateway-project", projectId),
  projectId,
  haGroupId: `ha-${randomBytes(4).toString("hex")}`,
  bindingVersion: 2,
  gatewayId: `gateway-${randomBytes(4).toString("hex")}`,
  gatewayOnline: true,
  entries: [],
  blockers: [],
  counts: { modelSites: 0, routes: 0, environmentCredentials: 0, dependencyTasks: 0 },
  activeTaskRefs: [],
};
const payload = {
  companyId,
  projectId,
  haGroupId: manifest.haGroupId,
  bindingVersion: manifest.bindingVersion,
  gatewayId: manifest.gatewayId,
  manifest,
  actorDigest,
};

const checks = [];
function check(name) {
  checks.push(name);
  process.stdout.write(`ok ${name}\n`);
}

try {
  await prisma.orchestrationEvent.createMany({
    data: [
      {
        id: `gateway-migration:${batchId}:1`,
        eventType: "created",
        aggregateType: AGGREGATE_TYPE,
        aggregateId: batchId,
        aggregateVersion: 1,
        sequence: 1,
        correlationId,
        causationId: commandId,
        commandId,
        actorType: "user",
        actorId: actorDigest,
        occurredAt: now,
        payload,
      },
      {
        id: `gateway-migration:${batchId}:2`,
        eventType: "dispatched",
        aggregateType: AGGREGATE_TYPE,
        aggregateId: batchId,
        aggregateVersion: 2,
        sequence: 2,
        correlationId,
        causationId: commandId,
        commandId,
        actorType: "user",
        actorId: actorDigest,
        occurredAt: new Date(now.getTime() + 1_000),
        payload,
      },
    ],
  });
  check("真实数据库：合成 created/dispatched 事件写入成功");

  const batches = await listGatewayMigrationBatches({ companyId });
  assert.equal(batches.length, 1);
  assert.equal(batches[0].batchId, batchId);
  assert.equal(batches[0].status, "dispatched");
  assert.equal(batches[0].projectId, projectId);
  assert.equal(batches[0].haGroupId, manifest.haGroupId);
  check("真实数据库：列表查询按公司摘要过滤并回放为 dispatched");

  const loaded = await loadGatewayMigrationBatch({ batchId, companyId });
  assert.equal(loaded.batchId, batchId);
  assert.equal(loaded.bindingVersion, 2);
  assert.equal(loaded.createdByActorDigest, actorDigest);
  assert.deepEqual(loaded.manifest.counts, manifest.counts);
  check("真实数据库：单批次回读字段与写入一致");

  const otherCompany = await listGatewayMigrationBatches({ companyId: randomBytes(16).toString("hex") });
  assert.equal(otherCompany.length, 0);
  check("真实数据库：跨公司查询不可见（公司摘要隔离）");
} finally {
  await prisma.orchestrationEvent.deleteMany({
    where: { aggregateType: AGGREGATE_TYPE, aggregateId: batchId },
  });
  await prisma.orchestrationAggregateSequence.deleteMany({
    where: { aggregateType: AGGREGATE_TYPE, aggregateId: batchId },
  });
  await prisma.$disconnect();
  check("真实数据库：测试事件与聚合序列已清理");
}

process.stdout.write(`migration db live check passed: ${checks.length} checks\n`);
