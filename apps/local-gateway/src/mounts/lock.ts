/**
 * 项目挂载点单写锁与 fencing（设计文档 §6.4）。
 *
 * 每个挂载点（`/projects/<slug>/<mount-name>`）拥有独立单写锁：
 * - 同一挂载点同一时刻只允许一个写入者，第二个写入者返回 `mount_write_lock_conflict`；
 * - 每次成功获取都会分配单调递增的 fencing epoch，陈旧 epoch 的续约/释放/获取
 *   返回 `stale_fencing`，用于在网关重启或脑裂后隔离旧写入者；
 * - 锁记录可通过内存或文件存储持久化，进程重启后能恢复“谁在写”和 epoch 高水位；
 * - 时钟与存储均可注入，便于测试与后续替换为 SQLite/共享存储实现。
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { MOUNT_SEGMENT_PATTERN, mountError, mountKey, type MountRef } from "./types";

export const DEFAULT_MOUNT_LOCK_TTL_MS = 60_000;

/** 持久化的单写锁记录；`released` 为 true 时仅保留 epoch 高水位。 */
export interface MountLockRecord {
  readonly mountKey: string;
  readonly owner: string;
  readonly epoch: number;
  /** ISO-8601 获取时间。 */
  readonly acquiredAt: string;
  /** ISO-8601 租约到期时间。 */
  readonly expiresAt: string;
  readonly released: boolean;
  readonly updatedAt: string;
}

/** 锁存储：内存实现用于单测，文件实现用于进程重启恢复；真实部署可替换为共享存储。 */
export interface MountLockStore {
  read(mountKey: string): Promise<MountLockRecord | null>;
  write(record: MountLockRecord): Promise<void>;
}

/** 锁快照：`active` 由注入时钟计算，供迁移/删除前的活跃写入者检查使用。 */
export interface MountLockSnapshot extends MountLockRecord {
  readonly active: boolean;
}

export interface MountLockLease {
  readonly mountKey: string;
  readonly owner: string;
  readonly epoch: number;
  readonly acquiredAt: string;
  readonly expiresAt: string;
  renew(): Promise<MountLockLease>;
  release(): Promise<void>;
}

export interface AcquireMountLockInput extends MountRef {
  readonly owner: string;
  readonly ttlMs?: number;
  /** 显式 fencing epoch；必须大于该挂载点的 epoch 高水位。 */
  readonly fencingEpoch?: number;
}

export interface MountLockManager {
  acquire(input: AcquireMountLockInput): Promise<MountLockLease>;
  renew(input: MountRef & { owner: string; epoch: number; ttlMs?: number }): Promise<MountLockLease>;
  release(input: MountRef & { owner: string; epoch: number }): Promise<void>;
  inspect(ref: MountRef): Promise<MountLockSnapshot | null>;
}

export function createMemoryMountLockStore(): MountLockStore {
  const records = new Map<string, MountLockRecord>();
  return {
    async read(key) {
      const record = records.get(key);
      return record ? structuredClone(record) : null;
    },
    async write(record) {
      records.set(record.mountKey, structuredClone(record));
    },
  };
}

/**
 * 文件锁存储：每个挂载点一个 JSON 文件，写入走“临时文件 + rename”原子替换。
 * `~/.locks` 之类的目录在真实部署中应位于持久卷上，进程重启后即可恢复。
 */
export function createFileMountLockStore(input: { directory: string }): MountLockStore {
  const directory = resolve(input.directory);
  return {
    async read(key) {
      const path = lockFilePath(directory, assertLockKey(key));
      try {
        return parseStoredRecord(await readFile(path, "utf8"), key);
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
    async write(record) {
      const path = lockFilePath(directory, assertLockKey(record.mountKey));
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
      await writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
      await rename(temporary, path);
    },
  };
}

function lockFilePath(directory: string, key: string): string {
  return join(directory, `${key.replace(/\//gu, "__")}.json`);
}

function assertLockKey(key: string): string {
  const segments = key.split("/");
  if (segments.length !== 2 || !segments.every((segment) => MOUNT_SEGMENT_PATTERN.test(segment))) {
    throw mountError("invalid_mount_name", `挂载点锁键不合法：${key}`);
  }
  return key;
}

function parseStoredRecord(raw: string, key: string): MountLockRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw mountError("mount_lock_store_corrupt", `挂载点写入锁文件已损坏：${key}`);
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw mountError("mount_lock_store_corrupt", `挂载点写入锁文件已损坏：${key}`);
  }
  const candidate = parsed as Partial<Record<keyof MountLockRecord, unknown>>;
  const valid = candidate.mountKey === key
    && typeof candidate.owner === "string"
    && candidate.owner.trim() !== ""
    && Number.isSafeInteger(candidate.epoch)
    && (candidate.epoch as number) >= 1
    && typeof candidate.acquiredAt === "string"
    && !Number.isNaN(Date.parse(candidate.acquiredAt))
    && typeof candidate.expiresAt === "string"
    && !Number.isNaN(Date.parse(candidate.expiresAt))
    && typeof candidate.released === "boolean"
    && typeof candidate.updatedAt === "string"
    && !Number.isNaN(Date.parse(candidate.updatedAt));
  if (!valid) throw mountError("mount_lock_store_corrupt", `挂载点写入锁文件已损坏：${key}`);
  return {
    mountKey: key,
    owner: candidate.owner as string,
    epoch: candidate.epoch as number,
    acquiredAt: candidate.acquiredAt as string,
    expiresAt: candidate.expiresAt as string,
    released: candidate.released as boolean,
    updatedAt: candidate.updatedAt as string,
  };
}

export function createMountLockManager(input: {
  store: MountLockStore;
  now?: () => Date;
  defaultTtlMs?: number;
}): MountLockManager {
  const store = input.store;
  const now = input.now ?? (() => new Date());
  const defaultTtlMs = input.defaultTtlMs ?? DEFAULT_MOUNT_LOCK_TTL_MS;
  let accessQueue: Promise<void> = Promise.resolve();

  const serialized = async <T>(operation: () => Promise<T>): Promise<T> => {
    const previous = accessQueue;
    let release!: () => void;
    accessQueue = new Promise<void>((resolveQueue) => {
      release = resolveQueue;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  };

  const leaseFor = (record: MountLockRecord, ref: MountRef): MountLockLease => ({
    mountKey: record.mountKey,
    owner: record.owner,
    epoch: record.epoch,
    acquiredAt: record.acquiredAt,
    expiresAt: record.expiresAt,
    renew: () => renew({ ...ref, owner: record.owner, epoch: record.epoch }),
    release: () => release({ ...ref, owner: record.owner, epoch: record.epoch }),
  });

  const renew = async (request: MountRef & { owner: string; epoch: number; ttlMs?: number }): Promise<MountLockLease> => {
    return serialized(async () => {
      const key = mountKey(request);
      const owner = assertOwner(request.owner);
      const ttl = resolveTtl(request.ttlMs);
      const timestamp = now();
      const record = await requireHeldLock(key, owner, request.epoch, timestamp.getTime());
      const next: MountLockRecord = {
        ...record,
        expiresAt: new Date(timestamp.getTime() + ttl).toISOString(),
        updatedAt: timestamp.toISOString(),
      };
      await store.write(next);
      return leaseFor(next, request);
    });
  };

  const release = async (request: MountRef & { owner: string; epoch: number }): Promise<void> => {
    await serialized(async () => {
      const key = mountKey(request);
      const owner = assertOwner(request.owner);
      const timestamp = now();
      const record = await requireHeldLock(key, owner, request.epoch, timestamp.getTime());
      await store.write({ ...record, released: true, updatedAt: timestamp.toISOString() });
    });
  };

  const requireHeldLock = async (
    key: string,
    owner: string,
    epoch: number,
    currentTimeMs: number,
  ): Promise<MountLockRecord> => {
    const record = await store.read(key);
    if (!record) {
      throw mountError("mount_lock_not_found", `挂载点 ${key} 当前没有写入锁记录`);
    }
    if (epoch < record.epoch) {
      throw mountError("stale_fencing", `挂载点 ${key} 的 fencing epoch ${epoch} 已过期（当前 ${record.epoch}）`);
    }
    if (record.released) {
      throw mountError("mount_write_lock_not_held", `挂载点 ${key} 的写入锁已释放，不能继续续约或释放`);
    }
    if (epoch !== record.epoch || owner !== record.owner) {
      throw mountError("mount_write_lock_not_held", `挂载点 ${key} 的写入锁不属于 ${owner}（epoch ${epoch}）`);
    }
    if (Date.parse(record.expiresAt) <= currentTimeMs) {
      throw mountError("mount_write_lock_expired", `挂载点 ${key} 的写入锁租约已过期，请重新获取`);
    }
    return record;
  };

  const inspect = async (ref: MountRef): Promise<MountLockSnapshot | null> => {
    const key = mountKey(ref);
    const record = await store.read(key);
    if (!record) return null;
    return {
      ...record,
      active: !record.released && Date.parse(record.expiresAt) > now().getTime(),
    };
  };

  return {
    async acquire(request) {
      return serialized(async () => {
        const key = mountKey(request);
        const owner = assertOwner(request.owner);
        const ttl = resolveTtl(request.ttlMs);
        const timestamp = now();
        const existing = await store.read(key);
        if (existing && !existing.released && Date.parse(existing.expiresAt) > timestamp.getTime()) {
          throw mountError(
            "mount_write_lock_conflict",
            `挂载点 ${key} 正被写入者 ${existing.owner} 占用（epoch ${existing.epoch}），拒绝第二个写入者`,
          );
        }
        const fencingHighWater = existing?.epoch ?? 0;
        const epoch = request.fencingEpoch === undefined
          ? fencingHighWater + 1
          : assertFencingEpoch(request.fencingEpoch);
        if (epoch <= fencingHighWater) {
          throw mountError(
            "stale_fencing",
            `挂载点 ${key} 的 fencing epoch ${epoch} 已过期（当前高水位 ${fencingHighWater}）`,
          );
        }
        const record: MountLockRecord = {
          mountKey: key,
          owner,
          epoch,
          acquiredAt: timestamp.toISOString(),
          expiresAt: new Date(timestamp.getTime() + ttl).toISOString(),
          released: false,
          updatedAt: timestamp.toISOString(),
        };
        await store.write(record);
        return leaseFor(record, request);
      });
    },
    renew,
    release,
    inspect,
  };
}

function assertOwner(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw mountError("invalid_mount_lock_owner", "挂载点写入者标识不能为空");
  }
  return value.trim();
}

function assertFencingEpoch(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw mountError("invalid_fencing_epoch", "fencing epoch 必须是大于 0 的整数");
  }
  return value;
}

function resolveTtl(value: unknown): number {
  if (value === undefined) return DEFAULT_MOUNT_LOCK_TTL_MS;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw mountError("invalid_mount_lock_ttl", "挂载点写入锁租约时长必须是大于 0 的整数毫秒");
  }
  return value;
}

function isMissing(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}
