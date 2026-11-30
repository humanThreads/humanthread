/**
 * 组级 Redis 租约（设计文档 §U8）。
 *
 * 语义：
 * - 获取使用 `SET key owner NX PX ttl`；默认 TTL 15 秒、续租间隔 5 秒；
 * - 续租使用 compare-and-renew（Lua 比较 owner 后 `PEXPIRE`），owner 不匹配返回 lost；
 * - Redis 不可用时返回 `lease_unavailable`，绝不产生新主（调用方保持 standby/none）；
 * - epoch 由组级计数器 `INCR` 分配，切主后严格单调递增，供 fencing 使用。
 *
 * 生产环境把 `GatewayRedisClient` 绑定到内网 Redis（TLS/密码由部署 Secret 提供）；
 * 真实 Redis 连通性在交付证据中按“待验证”标注。
 */
import { randomBytes } from "node:crypto";

import {
  assertFencingEpoch,
  assertSharedGroupId,
  assertSharedNodeId,
  gatewayHaError,
  isGatewayHaError,
} from "./shared-state";

export const DEFAULT_GATEWAY_LEASE_TTL_MS = 15_000;
export const DEFAULT_GATEWAY_LEASE_RENEW_MS = 5_000;
export const DEFAULT_GATEWAY_LEADER_CONFIRM_WINDOW_MS = 30_000;

/** compare-and-renew：owner 仍匹配时续期，返回 1；否则返回 0。 */
export const RENEW_LEASE_LUA = [
  "if redis.call('get', KEYS[1]) == ARGV[1] then",
  "  return redis.call('pexpire', KEYS[1], ARGV[2])",
  "else",
  "  return 0",
  "end",
].join("\n");

/** 最小 Redis 命令面：只覆盖租约与 epoch 所需命令，便于注入真实客户端或测试替身。 */
export interface GatewayRedisClient {
  set(key: string, value: string, options: { nx: true; px: number }): Promise<"OK" | null>;
  get(key: string): Promise<string | null>;
  incr(key: string): Promise<number>;
  del(key: string): Promise<number>;
  eval(script: string, keys: readonly string[], args: readonly string[]): Promise<unknown>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

export interface GatewayLease {
  readonly groupId: string;
  readonly nodeId: string;
  readonly epoch: number;
  readonly ttlMs: number;
  /** 持有者令牌（nodeId + 随机 nonce），用于 compare-and-renew 与 release。 */
  readonly token: string;
  readonly acquiredAt: string;
  readonly expiresAt: string;
}

export type AcquireLeaseResult =
  | { status: "acquired"; lease: GatewayLease }
  | { status: "held"; holder: string | null }
  | { status: "lease_unavailable"; errorCode: string };

export type RenewLeaseResult =
  | { status: "renewed"; lease: GatewayLease }
  | { status: "lost" }
  | { status: "lease_unavailable"; errorCode: string };

export interface LeaseManager {
  acquireLease(input: {
    groupId: string;
    nodeId: string;
    now?: Date;
    ttlMs?: number;
  }): Promise<AcquireLeaseResult>;
  renewLease(input: { lease: GatewayLease; now?: Date }): Promise<RenewLeaseResult>;
  releaseLease(input: { lease: GatewayLease }): Promise<{ released: boolean }>;
}

export function leaseKey(groupId: string): string {
  return `humanthread:gateway:ha:lease:${groupId}`;
}

export function leaseEpochKey(groupId: string): string {
  return `humanthread:gateway:ha:epoch:${groupId}`;
}

export function createLeaseManager(input: {
  redis: GatewayRedisClient;
  now?: () => Date;
  ttlMs?: number;
}): LeaseManager {
  const clock = input.now ?? (() => new Date());
  const defaultTtl = resolveTtl(input.ttlMs ?? DEFAULT_GATEWAY_LEASE_TTL_MS);

  const acquireLease: LeaseManager["acquireLease"] = async (acquireInput) => {
    const groupId = assertSharedGroupId(acquireInput.groupId);
    const nodeId = assertSharedNodeId(acquireInput.nodeId);
    const now = acquireInput.now ?? clock();
    const ttlMs = resolveTtl(acquireInput.ttlMs ?? defaultTtl);
    const key = leaseKey(groupId);
    const token = `${nodeId}:${randomBytes(8).toString("hex")}`;
    let acquired = false;
    try {
      const result = await input.redis.set(key, token, { nx: true, px: ttlMs });
      if (result !== "OK") {
        const holder = await input.redis.get(key);
        return { status: "held", holder };
      }
      acquired = true;
      const epoch = await input.redis.incr(leaseEpochKey(groupId));
      if (!Number.isSafeInteger(epoch) || epoch < 1) {
        throw gatewayHaError("gateway_state_invalid", "Redis 返回的租约 epoch 非法");
      }
      return {
        status: "acquired",
        lease: {
          groupId,
          nodeId,
          epoch,
          ttlMs,
          token,
          acquiredAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
        },
      };
    } catch (error) {
      // 已经拿到锁但后续步骤失败时尽力释放，避免锁泄漏；释放失败也不覆盖原错误。
      if (acquired) {
        await input.redis.del(key).catch(() => undefined);
      }
      return { status: "lease_unavailable", errorCode: redisFailureCode(error) };
    }
  };

  const renewLease: LeaseManager["renewLease"] = async (renewInput) => {
    const lease = renewInput.lease;
    const now = renewInput.now ?? clock();
    if (now.getTime() >= Date.parse(lease.expiresAt)) return { status: "lost" };
    try {
      const renewed = await input.redis.eval(
        RENEW_LEASE_LUA,
        [leaseKey(lease.groupId)],
        [lease.token, String(lease.ttlMs)],
      );
      if (Number(renewed) !== 1) return { status: "lost" };
      return {
        status: "renewed",
        lease: {
          ...lease,
          expiresAt: new Date(now.getTime() + lease.ttlMs).toISOString(),
        },
      };
    } catch (error) {
      return { status: "lease_unavailable", errorCode: redisFailureCode(error) };
    }
  };

  const releaseLease: LeaseManager["releaseLease"] = async ({ lease }) => {
    try {
      const current = await input.redis.get(leaseKey(lease.groupId));
      if (current !== lease.token) return { released: false };
      await input.redis.del(leaseKey(lease.groupId));
      return { released: true };
    } catch {
      return { released: false };
    }
  };

  return { acquireLease, renewLease, releaseLease };
}

/** 内存 Redis 替身：使用注入时钟计算过期，供单测、dry-run 烟测与本地进程验证。 */
export function createMemoryLeaseRedis(input: { now: () => Date }): GatewayRedisClient {
  const values = new Map<string, { value: string; expiresAtMs: number }>();
  const counters = new Map<string, number>();

  const live = (key: string): { value: string; expiresAtMs: number } | null => {
    const entry = values.get(key);
    if (!entry) return null;
    if (entry.expiresAtMs <= input.now().getTime()) {
      values.delete(key);
      return null;
    }
    return entry;
  };

  return {
    async set(key, value, options) {
      if (options.nx && live(key)) return null;
      values.set(key, { value, expiresAtMs: input.now().getTime() + options.px });
      return "OK";
    },
    async get(key) {
      return live(key)?.value ?? null;
    },
    async incr(key) {
      const next = (counters.get(key) ?? 0) + 1;
      counters.set(key, next);
      return next;
    },
    async del(key) {
      return values.delete(key) ? 1 : 0;
    },
    async eval(script, keys, args) {
      if (script !== RENEW_LEASE_LUA) throw gatewayHaError("gateway_redis_error", "不支持的 Redis 脚本");
      const entry = live(keys[0] ?? "");
      if (!entry || entry.value !== (args[0] ?? "")) return 0;
      const ttlMs = Number(args[1]);
      if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) {
        throw gatewayHaError("gateway_redis_error", "续租 TTL 非法");
      }
      values.set(keys[0]!, { value: entry.value, expiresAtMs: input.now().getTime() + ttlMs });
      return 1;
    },
    async ping() {
      return undefined;
    },
    async close() {
      return undefined;
    },
  };
}

/** 明确不可用的 Redis 替身：用于“Redis 故障不产生新主”的门禁测试与烟测。 */
export function createUnavailableLeaseRedis(): GatewayRedisClient {
  const failure = async (): Promise<never> => {
    throw gatewayHaError("gateway_redis_unavailable", "Redis 不可用");
  };
  return {
    set: failure,
    get: failure,
    incr: failure,
    del: failure,
    eval: failure,
    ping: failure,
    close: async () => undefined,
  };
}

function resolveTtl(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 300_000) {
    throw gatewayHaError("gateway_state_invalid", "租约 TTL 必须是 1-300000 毫秒的整数");
  }
  return value;
}

export function redisFailureCode(error: unknown): string {
  if (isGatewayHaError(error)) return error.code;
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return "gateway_redis_unavailable";
}
