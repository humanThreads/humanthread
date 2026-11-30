/**
 * HA 组级共享状态（设计文档 §U8，计划 Task U8）。
 *
 * 同一 HA 组的主备节点共享权威状态：凭证、预算、任务分配、leader hint 等。
 * 核心约束：
 * - 所有关键读写必须携带 `fencingEpoch`；低于高水位 epoch 的旧主返回
 *   `gateway_fenced`，同一 epoch 的第二个写入者（双主）同样被拒绝；
 * - 只有当前 leader 的 epoch 可以推进高水位，epoch 单调递增；
 * - 记录带单调版本号与写入者，重启后可恢复“谁写过什么”；
 * - 内存 adapter 用于单测与本地烟测，SQLite 共享卷 adapter 见
 *   `sqlite-shared-volume.ts`。
 */
import { createHash } from "node:crypto";

export type GatewayHaErrorCode =
  | "gateway_fenced"
  | "gateway_state_invalid"
  | "gateway_state_unavailable"
  | "gateway_leader_required"
  | "gateway_invalid_operation"
  | "gateway_lease_held"
  | "gateway_lease_lost"
  | "gateway_lease_unavailable"
  | "gateway_takeover_window_open"
  | "gateway_group_mismatch"
  | "gateway_redis_error"
  | "gateway_redis_unavailable";

export class GatewayHaError extends Error {
  readonly code: GatewayHaErrorCode;

  constructor(code: GatewayHaErrorCode, message: string) {
    super(message);
    this.name = "GatewayHaError";
    this.code = code;
  }
}

export function gatewayHaError(code: GatewayHaErrorCode, message: string): GatewayHaError {
  return new GatewayHaError(code, message);
}

export function isGatewayHaError(value: unknown): value is GatewayHaError {
  return value instanceof GatewayHaError;
}

/** leader hint 与主备确认共用的共享状态 key（无业务前缀）。 */
export const GATEWAY_HA_LEADERSHIP_KEY = "leadership";
export const GATEWAY_HA_GROUP_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/u;
export const GATEWAY_HA_NODE_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/u;
export const GATEWAY_HA_STATE_KEY_PATTERN = /^[A-Za-z0-9._:/@-]{1,191}$/u;

export interface SharedGatewayRecord<T = unknown> {
  readonly groupId: string;
  readonly key: string;
  readonly value: T;
  readonly fencingEpoch: number;
  readonly version: number;
  readonly updatedBy: string;
  readonly updatedAt: string;
}

export interface SharedGatewayReadInput {
  readonly groupId: string;
  readonly key: string;
  readonly fencingEpoch: number;
}

export interface SharedGatewayWriteInput<T> {
  readonly groupId: string;
  readonly key: string;
  readonly value: T;
  readonly fencingEpoch: number;
  readonly nodeId: string;
  readonly now: Date;
}

/**
 * 组级共享状态。
 *
 * `read`/`write` 是权威路径，必须带 fencing epoch；`inspect` 仅供 leader hint
 * 等无副作用展示读取，`readHighWater` 用于新 leader 初始化观测。
 */
export interface SharedGatewayState {
  read<T = unknown>(input: SharedGatewayReadInput): Promise<SharedGatewayRecord<T> | null>;
  write<T>(input: SharedGatewayWriteInput<T>): Promise<SharedGatewayRecord<T>>;
  readHighWater(groupId: string): Promise<number>;
  listKeys(groupId: string): Promise<readonly string[]>;
  inspect<T = unknown>(input: { groupId: string; key: string }): Promise<SharedGatewayRecord<T> | null>;
}

export interface SharedFencingMeta {
  readonly highWaterEpoch: number;
  readonly leaderNodeId: string | null;
}

export function assertSharedGroupId(value: unknown): string {
  if (typeof value !== "string" || !GATEWAY_HA_GROUP_PATTERN.test(value)) {
    throw gatewayHaError("gateway_state_invalid", "HA 组标识不能为空且必须为 1-64 位安全字符");
  }
  return value;
}

export function assertSharedNodeId(value: unknown): string {
  if (typeof value !== "string" || !GATEWAY_HA_NODE_PATTERN.test(value)) {
    throw gatewayHaError("gateway_state_invalid", "HA 节点标识不能为空且必须为 1-64 位安全字符");
  }
  return value;
}

export function assertFencingEpoch(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw gatewayHaError("gateway_state_invalid", "fencing epoch 必须是大于 0 的整数");
  }
  return value;
}

export function assertSharedStateKey(value: unknown): string {
  if (typeof value !== "string" || !GATEWAY_HA_STATE_KEY_PATTERN.test(value)) {
    throw gatewayHaError("gateway_state_invalid", "共享状态 key 不能为空且必须为 1-191 位安全字符");
  }
  return value;
}

export function assertSharedNow(value: unknown): Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw gatewayHaError("gateway_state_invalid", "共享状态写入时间必须是有效日期");
  }
  return value;
}

/**
 * 新标识字段统一落库为小写 32 位 MD5（仓库 AGENTS 规则）：共享卷 adapter 只保存
 * 摘要，不保存平台原始组/节点标识。
 */
export function gatewayHaDigest(namespace: string, value: string): string {
  return createHash("md5").update(`${namespace}\0${value}`).digest("hex");
}

/**
 * 计算一次写入被允许后的 fencing 元数据；不允许时抛 `gateway_fenced`。
 *
 * - epoch 低于高水位：旧主；
 * - epoch 等于高水位但写入者不是该 epoch 的 leader：双主；
 * - epoch 高于高水位：当前 leader，推进高水位并登记写入者。
 */
export function evaluateSharedWrite(
  current: SharedFencingMeta,
  input: { fencingEpoch: number; nodeId: string },
): SharedFencingMeta {
  if (input.fencingEpoch < current.highWaterEpoch) {
    throw gatewayHaError("gateway_fenced", "fencing epoch 已过期，旧主不得写入共享状态");
  }
  if (input.fencingEpoch === current.highWaterEpoch) {
    if (current.leaderNodeId !== null && current.leaderNodeId !== input.nodeId) {
      throw gatewayHaError("gateway_fenced", "同一 epoch 存在第二个写入者，拒绝双主写入");
    }
    return { highWaterEpoch: current.highWaterEpoch, leaderNodeId: input.nodeId };
  }
  return { highWaterEpoch: input.fencingEpoch, leaderNodeId: input.nodeId };
}

export function assertReadableEpoch(highWaterEpoch: number, fencingEpoch: number): void {
  if (fencingEpoch < highWaterEpoch) {
    throw gatewayHaError("gateway_fenced", "fencing epoch 低于共享状态高水位，拒绝旧主读取");
  }
}

interface MemoryGroupBucket {
  highWaterEpoch: number;
  leaderNodeId: string | null;
  records: Map<string, SharedGatewayRecord>;
}

/** 内存 adapter：单进程测试与 dry-run 烟测使用，不跨进程共享。 */
export function createMemorySharedGatewayState(): SharedGatewayState {
  const groups = new Map<string, MemoryGroupBucket>();

  const bucketFor = (groupId: string): MemoryGroupBucket => {
    const existing = groups.get(groupId);
    if (existing) return existing;
    const created: MemoryGroupBucket = { highWaterEpoch: 0, leaderNodeId: null, records: new Map() };
    groups.set(groupId, created);
    return created;
  };

  return {
    async read<T>(input: SharedGatewayReadInput): Promise<SharedGatewayRecord<T> | null> {
      const groupId = assertSharedGroupId(input.groupId);
      const key = assertSharedStateKey(input.key);
      const fencingEpoch = assertFencingEpoch(input.fencingEpoch);
      const bucket = groups.get(groupId);
      if (!bucket) return null;
      assertReadableEpoch(bucket.highWaterEpoch, fencingEpoch);
      const record = bucket.records.get(key);
      return record ? structuredClone(record) as SharedGatewayRecord<T> : null;
    },

    async write<T>(input: SharedGatewayWriteInput<T>): Promise<SharedGatewayRecord<T>> {
      const groupId = assertSharedGroupId(input.groupId);
      const key = assertSharedStateKey(input.key);
      const nodeId = assertSharedNodeId(input.nodeId);
      const fencingEpoch = assertFencingEpoch(input.fencingEpoch);
      const now = assertSharedNow(input.now);
      const bucket = bucketFor(groupId);
      const next = evaluateSharedWrite(bucket, { fencingEpoch, nodeId });
      bucket.highWaterEpoch = next.highWaterEpoch;
      bucket.leaderNodeId = next.leaderNodeId;
      const previous = bucket.records.get(key);
      const record: SharedGatewayRecord<T> = {
        groupId,
        key,
        value: structuredClone(input.value),
        fencingEpoch,
        version: (previous?.version ?? 0) + 1,
        updatedBy: nodeId,
        updatedAt: now.toISOString(),
      };
      bucket.records.set(key, structuredClone(record) as SharedGatewayRecord);
      return record;
    },

    async readHighWater(groupId: string): Promise<number> {
      const validated = assertSharedGroupId(groupId);
      return groups.get(validated)?.highWaterEpoch ?? 0;
    },

    async listKeys(groupId: string): Promise<readonly string[]> {
      const validated = assertSharedGroupId(groupId);
      return [...(groups.get(validated)?.records.keys() ?? [])].sort();
    },

    async inspect<T>(input: { groupId: string; key: string }): Promise<SharedGatewayRecord<T> | null> {
      const groupId = assertSharedGroupId(input.groupId);
      const key = assertSharedStateKey(input.key);
      const record = groups.get(groupId)?.records.get(key);
      return record ? structuredClone(record) as SharedGatewayRecord<T> : null;
    },
  };
}
