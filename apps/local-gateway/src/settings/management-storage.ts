import { statfs as nodeStatfs, stat as nodeStat } from "node:fs/promises";
import { join } from "node:path";

/**
 * 存储设置页只读视图：展示真实路径、状态库文件大小、WAL、磁盘容量与共享卷/
 * spool 配置。运行时挂载注册表尚未接入，本视图不伪造任何挂载点或容量。
 */
export interface StorageConsoleView {
  generatedAt: string;
  dataDir: string;
  logsDir: string;
  spoolDir: string | null;
  gatewayDatabase: {
    path: string;
    sizeBytes: number | null;
    walSizeBytes: number | null;
    shmSizeBytes: number | null;
    journalMode: string | null;
    errorCode: string | null;
  };
  disk: {
    path: string;
    availableBytes: number;
    totalBytes: number;
  } | null;
  diskErrorCode: string | null;
  sharedStatePath: string | null;
  sharedStateWalPath: string | null;
  redisConfigured: boolean;
  errors: readonly string[];
}

type FileStat = (path: string) => Promise<{ size: number }>;
type DiskStat = (path: string) => Promise<{ bavail: number; bsize: number; blocks: number }>;

export interface StorageConsoleInput {
  dataDir: string;
  logsDir: string;
  spoolDir?: string | null;
  databasePath?: string;
  journalMode?: string | null;
  sharedStatePath?: string | null;
  redisUrlConfigured?: boolean;
  stat?: FileStat;
  statfs?: DiskStat;
  now?: () => Date;
}

export async function loadStorageConsoleView(input: StorageConsoleInput): Promise<StorageConsoleView> {
  const dataDir = input.dataDir;
  const databasePath = input.databasePath ?? join(dataDir, "gateway.db");
  const stat = input.stat ?? nodeStat;
  const statfs = input.statfs ?? nodeStatfs;
  const errors: string[] = [];

  const [sizeBytes, walSizeBytes, shmSizeBytes] = await Promise.all([
    statSize(stat, databasePath),
    statSize(stat, `${databasePath}-wal`),
    statSize(stat, `${databasePath}-shm`),
  ]);
  const databaseError = sizeBytes === null ? "gateway_storage_database_unavailable" : null;
  if (databaseError) errors.push(databaseError);

  let disk: StorageConsoleView["disk"] = null;
  let diskErrorCode: string | null = null;
  try {
    const usage = await statfs(dataDir);
    disk = {
      path: dataDir,
      availableBytes: Math.max(0, usage.bavail) * Math.max(0, usage.bsize),
      totalBytes: Math.max(0, usage.blocks) * Math.max(0, usage.bsize),
    };
  } catch (error) {
    diskErrorCode = errorCodeOf(error) ?? "gateway_storage_disk_unavailable";
    errors.push("gateway_storage_disk_unavailable");
  }

  const sharedStatePath = input.sharedStatePath?.trim() || null;
  return {
    generatedAt: (input.now ?? (() => new Date()))().toISOString(),
    dataDir,
    logsDir: input.logsDir,
    spoolDir: input.spoolDir?.trim() || null,
    gatewayDatabase: {
      path: databasePath,
      sizeBytes,
      walSizeBytes,
      shmSizeBytes,
      journalMode: input.journalMode ?? null,
      errorCode: databaseError,
    },
    disk,
    diskErrorCode,
    sharedStatePath,
    sharedStateWalPath: sharedStatePath ? `${sharedStatePath}-wal` : null,
    redisConfigured: input.redisUrlConfigured ?? false,
    errors,
  };
}

async function statSize(stat: FileStat, path: string): Promise<number | null> {
  try {
    const value = await stat(path);
    return Number.isFinite(value.size) && value.size >= 0 ? value.size : null;
  } catch {
    return null;
  }
}

function errorCodeOf(error: unknown): string | null {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return null;
}
