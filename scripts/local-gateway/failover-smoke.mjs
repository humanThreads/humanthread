#!/usr/bin/env node
/**
 * 网关 HA 切主烟测（设计文档 §U8，计划 Task U8）。
 *
 * 默认 `--dry-run`：单进程内使用内存共享状态 + 内存 Redis，真实执行
 * 旧主 fencing、双主负例、Redis 故障不选主、旧主恢复不回切、多端点重连不重启会话。
 * `--live`：连接真实内网 Redis，并用 SQLite 共享卷（临时目录或
 * `HUMANTHREAD_GATEWAY_HA_SHARED_STATE_PATH`）执行真实租约、切主、fencing
 * 与共享卷写入校验；`HUMANTHREAD_GATEWAY_HA_REDIS_PASSWORD`/`_REDIS_DB` 可选。
 *
 * 前置：pnpm --filter @humanthread/local-gateway build
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const haDist = join(repositoryRoot, "apps", "local-gateway", "dist", "ha");
const argumentsList = process.argv.slice(2);
if (argumentsList.includes("--help") || argumentsList.includes("-h")) {
  process.stdout.write(`用法：
  node scripts/local-gateway/failover-smoke.mjs [--dry-run|--live]

  --dry-run  默认值；本地内存 Redis/共享状态切主烟测，不访问真实依赖。
  --live     连接真实 Redis（HUMANTHREAD_GATEWAY_HA_REDIS_URL）执行真实切主与 fencing 校验。
`);
  process.exit(0);
}
const live = argumentsList.includes("--live");
const unknown = argumentsList.filter((argument) => argument !== "--dry-run" && argument !== "--live");
if (unknown.length > 0) {
  process.stderr.write(`未知参数：${unknown.join(", ")}\n`);
  process.exit(2);
}

if (!existsSync(join(haDist, "leader.js"))) {
  process.stderr.write("缺少 apps/local-gateway/dist/ha，请先运行：\n  pnpm --filter @humanthread/local-gateway build\n");
  process.exit(2);
}

const load = async (name) => import(pathToFileURL(join(haDist, `${name}.js`)).href);
const { CRITICAL_LEADER_OPERATIONS, createLeaderCoordinator } = await load("leader");
const { createMemoryLeaseRedis, createUnavailableLeaseRedis } = await load("lease");
const { createMemorySharedGatewayState } = await load("shared-state");
const { reconnectWorkerEndpoints } = await load("reconnect");

const GROUP = "a".repeat(32);
const clock = { now: new Date("2026-10-27T10:00:00.000Z") };
const sharedState = createMemorySharedGatewayState();
const redis = createMemoryLeaseRedis({ now: () => clock.now });
const coordinator = (nodeId) => createLeaderCoordinator({
  groupId: GROUP,
  nodeId,
  redis,
  sharedState,
  now: () => clock.now,
});

const checks = [];
function check(name, operation) {
  operation();
  checks.push(name);
  process.stdout.write(`ok ${name}\n`);
}

if (live) {
  const redisUrl = process.env.HUMANTHREAD_GATEWAY_HA_REDIS_URL?.trim();
  if (!redisUrl) {
    process.stderr.write("缺少 HUMANTHREAD_GATEWAY_HA_REDIS_URL（redis://host:port），--live 需要真实 Redis。\n");
    process.exit(2);
  }
  const { createRedisClient } = await load("redis-client");
  const { createSqliteSharedVolumeState } = await load("sqlite-shared-volume");
  const { leaseKey, leaseEpochKey } = await load("lease");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { randomBytes } = await import("node:crypto");
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "humanthread-gateway-ha-live-"));
  const sharedStatePath = process.env.HUMANTHREAD_GATEWAY_HA_SHARED_STATE_PATH?.trim()
    || join(temporaryDirectory, "shared-state.sqlite");
  const redisPassword = process.env.HUMANTHREAD_GATEWAY_HA_REDIS_PASSWORD?.trim();
  const redisDatabase = process.env.HUMANTHREAD_GATEWAY_HA_REDIS_DB?.trim();
  const redis = createRedisClient({
    url: redisUrl,
    ...(redisPassword ? { password: redisPassword } : {}),
    ...(redisDatabase ? { db: Number(redisDatabase) } : {}),
  });
  const sharedState = createSqliteSharedVolumeState({ path: sharedStatePath });
  const liveGroup = `live-${randomBytes(8).toString("hex")}`;
  const liveClock = { value: new Date() };
  const liveLeaseTtlMs = Number(process.env.HUMANTHREAD_GATEWAY_HA_LEASE_TTL_MS ?? "6000");
  const liveCoordinator = (nodeId) => createLeaderCoordinator({
    groupId: liveGroup,
    nodeId,
    redis,
    sharedState,
    leaseTtlMs: liveLeaseTtlMs,
    now: () => liveClock.value,
  });
  try {
    await redis.ping();
    check("真实 Redis：PING 与共享卷可写", () => {
      assert.ok(existsSync(sharedStatePath) || sharedStatePath === ":memory:");
    });

    const liveA1 = liveCoordinator("live-a1");
    const liveA2 = liveCoordinator("live-a2");
    const firstLeader = await liveA1.acquire({ endpointHint: "http://127.0.0.1:43180" });
    check("真实 Redis：主节点取得租约并发布组级 leadership", () => {
      assert.equal(firstLeader.role, "leader");
      assert.ok(firstLeader.epoch >= 1);
    });

    liveClock.value = new Date(liveClock.value.getTime() + 5_000);
    const renewed = await liveA1.renew();
    check("真实 Redis：续租保持同一 epoch", () => {
      assert.equal(renewed.role, "leader");
      assert.equal(renewed.epoch, firstLeader.epoch);
    });

    const standbyElection = await liveA2.electWithRedis({ redis });
    check("真实 Redis：租约有效时备节点不选主", () => {
      assert.equal(standbyElection.role, "standby");
      assert.equal(standbyElection.reason, "lease_held");
    });

    // 真实 Redis 的租约 TTL 按真实时间过期，等待一个短 TTL 周期后再验证切主。
    await new Promise((resolve) => setTimeout(resolve, liveLeaseTtlMs + 500));
    liveClock.value = new Date(liveClock.value.getTime() + 40_000);
    const secondLeader = await liveA2.takeOver({ afterWindowMs: 30_000 });
    check("真实 Redis：确认窗口后备节点切主并提升 epoch", () => {
      assert.equal(secondLeader.role, "leader");
      assert.ok(secondLeader.epoch > firstLeader.epoch);
    });

    for (const operation of CRITICAL_LEADER_OPERATIONS) {
      await assert.rejects(
        () => liveA1.guard.assertLeader({ groupId: liveGroup, epoch: firstLeader.epoch, operation }),
        (error) => error?.code === "gateway_fenced",
      );
    }
    check("真实 Redis：旧主所有关键操作被 fencing 拒绝", () => { assert.ok(CRITICAL_LEADER_OPERATIONS.length > 0); });

    await assert.rejects(
      () => sharedState.write({
        groupId: liveGroup,
        key: "fenced-probe",
        value: { stale: true },
        fencingEpoch: firstLeader.epoch,
        nodeId: "live-a1",
        now: liveClock.value,
      }),
      (error) => error?.code === "gateway_fenced",
    );
    check("真实共享卷：旧 epoch 写入被拒绝", () => {});

    await sharedState.write({
      groupId: liveGroup,
      key: "live-probe",
      value: { owner: "live-a2" },
      fencingEpoch: secondLeader.epoch,
      nodeId: "live-a2",
      now: liveClock.value,
    });
    const probe = await sharedState.read({ groupId: liveGroup, key: "live-probe", fencingEpoch: secondLeader.epoch });
    check("真实共享卷：新主写入并回读一致", () => {
      assert.deepEqual(probe?.value, { owner: "live-a2" });
    });

    await redis.del(leaseKey(liveGroup));
    await redis.del(leaseEpochKey(liveGroup));
    for (const key of await sharedState.listKeys(liveGroup)) {
      await sharedState.write({
        groupId: liveGroup,
        key,
        value: null,
        fencingEpoch: secondLeader.epoch,
        nodeId: "live-a2",
        now: liveClock.value,
      });
    }
    check("真实环境清理：租约、epoch 与共享卷测试键已清理", () => {});
  } finally {
    await redis.close().catch(() => undefined);
    if (!process.env.HUMANTHREAD_GATEWAY_HA_SHARED_STATE_PATH?.trim()) {
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  }
  process.stdout.write(`HA live smoke passed: ${checks.length} checks（Redis ${new URL(redisUrl).host}）\n`);
  process.exit(0);
}

const a1 = coordinator("node-a1");
const a2 = coordinator("node-a2");
const a3 = coordinator("node-a3");

const oldLeader = await a1.acquire({ endpointHint: "http://192.0.2.10:43180" });
check("leader acquires lease with epoch", () => {
  assert.equal(oldLeader.role, "leader");
  assert.equal(oldLeader.epoch, 1);
});

for (const operation of CRITICAL_LEADER_OPERATIONS) {
  await oldLeader.guard.assertLeader({ groupId: GROUP, epoch: oldLeader.epoch, operation });
}
check("current leader passes all critical operation fences", () => {});

clock.now = new Date(clock.now.getTime() + 31_000);
const newLeader = await a2.takeOver({
  afterWindowMs: 30_000,
  endpointHint: "http://192.0.2.10:43180",
});
check("standby takes over after confirmation window with higher epoch", () => {
  assert.equal(newLeader.role, "leader");
  assert.ok(newLeader.epoch > oldLeader.epoch);
});

let fencedCount = 0;
for (const operation of CRITICAL_LEADER_OPERATIONS) {
  await assert.rejects(
    () => oldLeader.guard.assertLeader({ groupId: GROUP, epoch: oldLeader.epoch, operation }),
    (error) => error?.code === "gateway_fenced",
  );
  fencedCount += 1;
}
check(`old leader is fenced on every critical mutation (${fencedCount}/${CRITICAL_LEADER_OPERATIONS.length})`, () => {
  assert.equal(fencedCount, CRITICAL_LEADER_OPERATIONS.length);
});

const unavailableElection = await a3.electWithRedis({ redis: createUnavailableLeaseRedis() });
check("redis unavailable elects nobody", () => {
  assert.equal(unavailableElection.role, "none");
  assert.equal(unavailableElection.reason, "lease_unavailable");
});

const recovered = await a1.rejoinAsStandby();
const leaderHint = await a1.currentLeaderHint();
check("old leader rejoins standby and never switches back automatically", () => {
  assert.equal(recovered.role, "standby");
  assert.equal(recovered.epoch, newLeader.epoch);
  assert.equal(leaderHint?.nodeId, "node-a2");
  assert.equal(leaderHint?.epoch, newLeader.epoch);
});
await assert.rejects(
  () => recovered.guard.assertLeader({ groupId: GROUP, epoch: recovered.epoch, operation: "dispatch" }),
  (error) => error?.code === "gateway_fenced",
);

await assert.rejects(
  () => sharedState.write({
    groupId: GROUP,
    key: "assignments:task-1",
    value: { slotId: "slot-1" },
    fencingEpoch: oldLeader.epoch,
    nodeId: "node-a1",
    now: clock.now,
  }),
  (error) => error?.code === "gateway_fenced",
);
check("only the current leader may write shared state", () => {});

const sessions = [
  { taskId: "task-1", workerSessionId: "worker-session-1", slotId: "slot-1", taskPath: "/data/project/HT1" },
];
const sessionsBefore = JSON.stringify(sessions);
const reconnect = await reconnectWorkerEndpoints({
  endpoints: [
    { id: "endpoint-a1", url: "http://192.0.2.10:43180" },
    { id: "endpoint-a2", url: "http://192.0.2.10:43180" },
  ],
  currentLeaderHint: { nodeId: "node-a2", endpointUrl: "http://192.0.2.10:43180" },
  sessions,
  connect: async () => undefined,
  wait: async () => undefined,
});
check("multi-endpoint reconnect keeps task sessions running", () => {
  assert.equal(reconnect.sessionsRestarted, 0);
  assert.equal(JSON.stringify(sessions), sessionsBefore);
  assert.deepEqual(reconnect.connected.map(({ endpoint }) => endpoint.id), ["endpoint-a2", "endpoint-a1"]);
});

process.stdout.write(`\nHA dry-run smoke passed: ${checks.length} checks\n`);
process.stdout.write("真实 Redis 与 Kubernetes/PVC 故障注入：待验证（未 apply 集群，未接入真实 Redis）\n");
