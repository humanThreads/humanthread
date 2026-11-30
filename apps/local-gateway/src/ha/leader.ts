/**
 * HA 组 leader 协调与 fencing（设计文档 §U8，计划 Task U8）。
 *
 * 关键规则：
 * - 组内同一时刻只有一个有效 leader：Redis 租约 + 组级共享状态双写确认；
 * - 切主必须等待确认窗口（默认 30 秒），旧主心跳过期后才能提升备节点；
 * - 旧主恢复后保持 standby，绝不自动回切；
 * - 所有关键操作（派发、签发会话、写凭证、预算结算）必须通过
 *   `LeaderGuard.assertLeader`，epoch 不匹配统一抛稳定码 `gateway_fenced`；
 * - Redis 不可用时不做选举、不产生新主。
 */
import {
  DEFAULT_GATEWAY_LEADER_CONFIRM_WINDOW_MS,
  DEFAULT_GATEWAY_LEASE_TTL_MS,
  createLeaseManager,
  type GatewayLease,
  type GatewayRedisClient,
  type LeaseManager,
} from "./lease";
import {
  GATEWAY_HA_LEADERSHIP_KEY,
  assertFencingEpoch,
  assertSharedGroupId,
  assertSharedNodeId,
  gatewayHaError,
  isGatewayHaError,
  type SharedGatewayState,
} from "./shared-state";

export const CRITICAL_LEADER_OPERATIONS = [
  "dispatch",
  "sign-session",
  "credential-write",
  "budget-settle",
] as const;

export type LeaderCriticalOperation = (typeof CRITICAL_LEADER_OPERATIONS)[number];

export type GatewayLeaderRole = "leader" | "standby" | "none";

export function isLeaderCriticalOperation(value: unknown): value is LeaderCriticalOperation {
  return typeof value === "string" && (CRITICAL_LEADER_OPERATIONS as readonly string[]).includes(value);
}

export interface LeaderGuard {
  /**
   * 关键操作前校验当前 leader fence；epoch 不匹配或不再是 leader 时抛
   * `gateway_fenced`，非法 operation 抛 `gateway_invalid_operation`。
   */
  assertLeader(input: {
    groupId: string;
    epoch: number;
    operation: LeaderCriticalOperation;
  }): Promise<void>;
}

export interface GatewayLeaderHandle {
  readonly groupId: string;
  readonly nodeId: string;
  readonly role: GatewayLeaderRole;
  readonly epoch: number;
  readonly lease: GatewayLease | null;
  readonly acquiredAt: string | null;
  readonly expiresAt: string | null;
  readonly guard: LeaderGuard;
}

export interface LeaderElectionResult {
  readonly role: GatewayLeaderRole;
  readonly epoch?: number;
  readonly reason?: "lease_unavailable" | "lease_held";
}

export interface GatewayLeaderHint {
  readonly groupId: string;
  readonly nodeId: string;
  readonly epoch: number;
  readonly endpointHint: string | null;
  readonly lastSeenAt: string;
}

export interface LeaderCoordinator {
  readonly guard: LeaderGuard;
  current(): GatewayLeaderHandle;
  currentLeaderHint(): Promise<GatewayLeaderHint | null>;
  acquire(input?: { groupId?: string; nodeId?: string; now?: Date; endpointHint?: string | null }): Promise<GatewayLeaderHandle>;
  electWithRedis(input: {
    redis: GatewayRedisClient;
    now?: Date;
    endpointHint?: string | null;
  }): Promise<LeaderElectionResult>;
  takeOver(input?: {
    groupId?: string;
    nodeId?: string;
    afterWindowMs?: number;
    now?: Date;
    endpointHint?: string | null;
  }): Promise<GatewayLeaderHandle>;
  renew(input?: { now?: Date }): Promise<GatewayLeaderHandle>;
  rejoinAsStandby(input?: { now?: Date }): Promise<GatewayLeaderHandle>;
  stepDown(input?: { release?: boolean }): Promise<GatewayLeaderHandle>;
}

interface LeadershipSnapshot {
  role: GatewayLeaderRole;
  epoch: number;
  lease: GatewayLease | null;
  acquiredAt: string | null;
  expiresAt: string | null;
}

export function createLeaderCoordinator(input: {
  groupId: string;
  nodeId: string;
  redis: GatewayRedisClient;
  sharedState: SharedGatewayState;
  now?: () => Date;
  leaseTtlMs?: number;
  confirmWindowMs?: number;
}): LeaderCoordinator {
  const groupId = assertSharedGroupId(input.groupId);
  const nodeId = assertSharedNodeId(input.nodeId);
  const clock = input.now ?? (() => new Date());
  const leaseTtlMs = input.leaseTtlMs ?? DEFAULT_GATEWAY_LEASE_TTL_MS;
  const confirmWindowMs = input.confirmWindowMs ?? DEFAULT_GATEWAY_LEADER_CONFIRM_WINDOW_MS;
  if (!Number.isSafeInteger(confirmWindowMs) || confirmWindowMs < 1) {
    throw gatewayHaError("gateway_state_invalid", "主备确认窗口必须是大于 0 的整数毫秒");
  }

  let redis = input.redis;
  let leases: LeaseManager = createLeaseManager({ redis, now: clock, ttlMs: leaseTtlMs });
  let state: LeadershipSnapshot = { role: "none", epoch: 0, lease: null, acquiredAt: null, expiresAt: null };

  const useRedis = (client: GatewayRedisClient): void => {
    redis = client;
    leases = createLeaseManager({ redis, now: clock, ttlMs: leaseTtlMs });
  };

  const currentHandle = (): GatewayLeaderHandle => ({
    groupId,
    nodeId,
    role: state.role,
    epoch: state.epoch,
    lease: state.lease,
    acquiredAt: state.acquiredAt,
    expiresAt: state.expiresAt,
    guard,
  });

  const demote = async (): Promise<void> => {
    state = {
      role: "standby",
      epoch: await safeHighWater(),
      lease: null,
      acquiredAt: null,
      expiresAt: null,
    };
  };

  const safeHighWater = async (): Promise<number> => {
    try {
      return await input.sharedState.readHighWater(groupId);
    } catch {
      return state.epoch;
    }
  };

  const publishLeadership = async (now: Date, endpointHint: string | null): Promise<void> => {
    if (state.role !== "leader" || state.lease === null) {
      throw gatewayHaError("gateway_leader_required", "只有当前 leader 可以发布 leadership 记录");
    }
    await input.sharedState.write({
      groupId,
      key: GATEWAY_HA_LEADERSHIP_KEY,
      value: {
        nodeId,
        epoch: state.epoch,
        role: "leader",
        endpointHint,
        lastSeenAt: now.toISOString(),
        acquiredAt: state.acquiredAt,
        expiresAt: state.expiresAt,
      },
      fencingEpoch: state.epoch,
      nodeId,
      now,
    });
  };

  const assertGroup = (candidate: string | undefined): void => {
    if (candidate === undefined) return;
    if (candidate !== groupId) throw gatewayHaError("gateway_group_mismatch", "HA 组不匹配");
  };

  const assertNode = (candidate: string | undefined): void => {
    if (candidate === undefined) return;
    if (candidate !== nodeId) throw gatewayHaError("gateway_group_mismatch", "HA 节点不匹配");
  };

  const readLeadership = async (): Promise<GatewayLeaderHint | null> => {
    const record = await input.sharedState.inspect<{
      nodeId?: unknown;
      epoch?: unknown;
      endpointHint?: unknown;
      lastSeenAt?: unknown;
    }>({ groupId, key: GATEWAY_HA_LEADERSHIP_KEY });
    if (!record || typeof record.value !== "object" || record.value === null) return null;
    const value = record.value;
    if (typeof value.nodeId !== "string" || typeof value.epoch !== "number"
      || typeof value.lastSeenAt !== "string") return null;
    return {
      groupId,
      nodeId: value.nodeId,
      epoch: value.epoch,
      endpointHint: typeof value.endpointHint === "string" ? value.endpointHint : null,
      lastSeenAt: value.lastSeenAt,
    };
  };

  const assertLeader: LeaderGuard["assertLeader"] = async (guardInput) => {
    if (!isLeaderCriticalOperation(guardInput.operation)) {
      throw gatewayHaError("gateway_invalid_operation", `未知的关键操作：${String(guardInput.operation)}`);
    }
    if (guardInput.groupId !== groupId) throw gatewayHaError("gateway_fenced", "HA 组不匹配");
    const epoch = assertFencingEpoch(guardInput.epoch);
    if (state.role !== "leader" || state.lease === null) {
      throw gatewayHaError("gateway_fenced", "当前节点不是 leader，拒绝关键操作");
    }
    if (state.epoch !== epoch) throw gatewayHaError("gateway_fenced", "fencing epoch 已变化");
    const now = clock();
    if (now.getTime() >= Date.parse(state.lease.expiresAt)) {
      await demote();
      throw gatewayHaError("gateway_fenced", "leader 租约已过期，拒绝关键操作");
    }
    // Redis owner 校验：租约被更高 epoch 的节点抢走后立即拒绝。
    let owner: string | null;
    try {
      owner = await redis.get(`humanthread:gateway:ha:lease:${groupId}`);
    } catch {
      throw gatewayHaError("gateway_fenced", "无法确认 leader 租约，按失败关闭处理");
    }
    if (owner !== state.lease.token) {
      await demote();
      throw gatewayHaError("gateway_fenced", "leader 租约已被其他节点持有");
    }
    // 共享状态双确认：旧主读到更高高水位或他人 leadership 记录时被 fence。
    const record = await input.sharedState.read({
      groupId,
      key: GATEWAY_HA_LEADERSHIP_KEY,
      fencingEpoch: epoch,
    });
    if (!record) throw gatewayHaError("gateway_fenced", "缺少当前 epoch 的 leadership 记录");
    const value = record.value as { nodeId?: unknown; epoch?: unknown } | null;
    if (!value || value.nodeId !== nodeId || value.epoch !== epoch) {
      throw gatewayHaError("gateway_fenced", "共享状态中的 leader 已不是当前节点");
    }
  };

  const guard: LeaderGuard = { assertLeader };

  const coordinator: LeaderCoordinator = {
    guard,
    current: currentHandle,

    async currentLeaderHint() {
      return readLeadership();
    },

    async acquire(acquireInput = {}) {
      assertGroup(acquireInput.groupId);
      assertNode(acquireInput.nodeId);
      const now = acquireInput.now ?? clock();
      const result = await leases.acquireLease({ groupId, nodeId, now, ttlMs: leaseTtlMs });
      if (result.status === "acquired") {
        state = {
          role: "leader",
          epoch: result.lease.epoch,
          lease: result.lease,
          acquiredAt: result.lease.acquiredAt,
          expiresAt: result.lease.expiresAt,
        };
        await publishLeadership(now, acquireInput.endpointHint ?? null);
        return currentHandle();
      }
      if (result.status === "held") {
        state = {
          role: "standby",
          epoch: await safeHighWater(),
          lease: null,
          acquiredAt: null,
          expiresAt: null,
        };
        return currentHandle();
      }
      state = {
        role: "none",
        epoch: await safeHighWater(),
        lease: null,
        acquiredAt: null,
        expiresAt: null,
      };
      return currentHandle();
    },

    async electWithRedis(electInput) {
      const now = electInput.now ?? clock();
      const transientLeases = createLeaseManager({ redis: electInput.redis, now: clock, ttlMs: leaseTtlMs });
      const result = await transientLeases.acquireLease({ groupId, nodeId, now, ttlMs: leaseTtlMs });
      if (result.status === "lease_unavailable") {
        return { role: "none", reason: "lease_unavailable" };
      }
      if (result.status === "held") {
        state = {
          role: "standby",
          epoch: await safeHighWater(),
          lease: null,
          acquiredAt: null,
          expiresAt: null,
        };
        return { role: "standby", epoch: state.epoch, reason: "lease_held" };
      }
      useRedis(electInput.redis);
      state = {
        role: "leader",
        epoch: result.lease.epoch,
        lease: result.lease,
        acquiredAt: result.lease.acquiredAt,
        expiresAt: result.lease.expiresAt,
      };
      await publishLeadership(now, electInput.endpointHint ?? null);
      return { role: "leader", epoch: state.epoch };
    },

    async takeOver(takeOverInput = {}) {
      assertGroup(takeOverInput.groupId);
      assertNode(takeOverInput.nodeId);
      const now = takeOverInput.now ?? clock();
      const windowMs = takeOverInput.afterWindowMs ?? confirmWindowMs;
      if (!Number.isSafeInteger(windowMs) || windowMs < 1) {
        throw gatewayHaError("gateway_state_invalid", "主备确认窗口必须是大于 0 的整数毫秒");
      }
      const leadership = await readLeadership();
      if (leadership) {
        const elapsed = now.getTime() - Date.parse(leadership.lastSeenAt);
        if (!Number.isFinite(elapsed)) {
          throw gatewayHaError("gateway_state_invalid", "leadership 记录的心跳时间非法");
        }
        if (elapsed < windowMs) {
          throw gatewayHaError("gateway_takeover_window_open", "主备确认窗口未结束，拒绝接管");
        }
      }
      const result = await leases.acquireLease({ groupId, nodeId, now, ttlMs: leaseTtlMs });
      if (result.status === "lease_unavailable") {
        throw gatewayHaError("gateway_lease_unavailable", "Redis 不可用，拒绝切主");
      }
      if (result.status === "held") {
        throw gatewayHaError("gateway_lease_held", "旧主租约仍有效，拒绝切主");
      }
      state = {
        role: "leader",
        epoch: result.lease.epoch,
        lease: result.lease,
        acquiredAt: result.lease.acquiredAt,
        expiresAt: result.lease.expiresAt,
      };
      await publishLeadership(now, takeOverInput.endpointHint ?? null);
      return currentHandle();
    },

    async renew(renewInput = {}) {
      if (state.role !== "leader" || state.lease === null) return currentHandle();
      const now = renewInput.now ?? clock();
      const result = await leases.renewLease({ lease: state.lease, now });
      if (result.status === "renewed") {
        state = {
          ...state,
          lease: result.lease,
          acquiredAt: result.lease.acquiredAt,
          expiresAt: result.lease.expiresAt,
        };
        try {
          await publishLeadership(now, null);
        } catch (error) {
          if (isGatewayHaError(error) && error.code === "gateway_fenced") {
            await demote();
            return currentHandle();
          }
          throw error;
        }
        return currentHandle();
      }
      if (result.status === "lease_unavailable") {
        // Redis 抖动不立即放弃 leadership；本地租约到期后 guard 会失败关闭。
        if (now.getTime() >= Date.parse(state.lease.expiresAt)) {
          await demote();
        }
        return currentHandle();
      }
      await demote();
      return currentHandle();
    },

    async rejoinAsStandby() {
      // 恢复的旧主只观测共享状态，绝不主动抢租约（不自动回切）。
      state = {
        role: "standby",
        epoch: await safeHighWater(),
        lease: null,
        acquiredAt: null,
        expiresAt: null,
      };
      return currentHandle();
    },

    async stepDown(stepDownInput = {}) {
      if (stepDownInput.release !== false && state.lease !== null) {
        await leases.releaseLease({ lease: state.lease });
      }
      await demote();
      return currentHandle();
    },
  };
  return coordinator;
}
