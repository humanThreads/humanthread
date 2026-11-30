import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { loadStorageConsoleView } from "./management-storage";

const paths: string[] = [];

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function dataDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "gateway-storage-"));
  paths.push(directory);
  return directory;
}

describe("gateway storage console view", () => {
  it("reports real database, WAL, spool and disk sizes", async () => {
    const directory = await dataDir();
    await writeFile(join(directory, "gateway.db"), Buffer.alloc(1_234));
    await writeFile(join(directory, "gateway.db-wal"), Buffer.alloc(2_000));
    await writeFile(join(directory, "gateway.db-shm"), Buffer.alloc(32));

    const view = await loadStorageConsoleView({
      dataDir: directory,
      logsDir: "/logs",
      spoolDir: "/data/logs-spool",
      sharedStatePath: "/var/lib/humanthread-ha/gateway-ha.db",
      redisUrlConfigured: true,
      journalMode: "wal",
      statfs: async () => ({ bavail: 1_024, bsize: 4_096, blocks: 2_048 }),
      now: () => new Date("2026-11-04T12:00:00.000Z"),
    });

    expect(view.dataDir).toBe(directory);
    expect(view.logsDir).toBe("/logs");
    expect(view.spoolDir).toBe("/data/logs-spool");
    expect(view.gatewayDatabase).toEqual({
      path: join(directory, "gateway.db"),
      sizeBytes: 1_234,
      walSizeBytes: 2_000,
      shmSizeBytes: 32,
      journalMode: "wal",
      errorCode: null,
    });
    expect(view.disk).toEqual({
      path: directory,
      availableBytes: 1_024 * 4_096,
      totalBytes: 2_048 * 4_096,
    });
    expect(view.sharedStatePath).toBe("/var/lib/humanthread-ha/gateway-ha.db");
    expect(view.sharedStateWalPath).toBe("/var/lib/humanthread-ha/gateway-ha.db-wal");
    expect(view.redisConfigured).toBe(true);
    expect(view.generatedAt).toBe("2026-11-04T12:00:00.000Z");
    expect(view.errors).toEqual([]);
  });

  it("keeps missing optional files and spool honest instead of faking zero usage", async () => {
    const directory = await dataDir();
    await writeFile(join(directory, "gateway.db"), Buffer.alloc(16));

    const view = await loadStorageConsoleView({
      dataDir: directory,
      logsDir: "/logs",
      statfs: async () => ({ bavail: 1, bsize: 1, blocks: 2 }),
      now: () => new Date("2026-11-04T12:00:00.000Z"),
    });

    expect(view.gatewayDatabase.sizeBytes).toBe(16);
    expect(view.gatewayDatabase.walSizeBytes).toBeNull();
    expect(view.gatewayDatabase.shmSizeBytes).toBeNull();
    expect(view.spoolDir).toBeNull();
    expect(view.sharedStatePath).toBeNull();
    expect(view.sharedStateWalPath).toBeNull();
    expect(view.redisConfigured).toBe(false);
  });

  it("reports statfs failure without inventing capacity", async () => {
    const directory = await dataDir();
    await writeFile(join(directory, "gateway.db"), Buffer.alloc(8));

    const view = await loadStorageConsoleView({
      dataDir: directory,
      logsDir: "/logs",
      statfs: async () => {
        throw Object.assign(new Error("unsupported"), { code: "ENOSYS" });
      },
      now: () => new Date("2026-11-04T12:00:00.000Z"),
    });

    expect(view.disk).toBeNull();
    expect(view.diskErrorCode).toBe("ENOSYS");
    expect(view.errors).toContain("gateway_storage_disk_unavailable");
  });

  it("reports an unreadable database path instead of showing zero bytes", async () => {
    const view = await loadStorageConsoleView({
      dataDir: "/definitely/missing/gateway-data",
      logsDir: "/logs",
      statfs: async () => ({ bavail: 0, bsize: 0, blocks: 0 }),
      now: () => new Date("2026-11-04T12:00:00.000Z"),
    });

    expect(view.gatewayDatabase.sizeBytes).toBeNull();
    expect(view.gatewayDatabase.errorCode).toBe("gateway_storage_database_unavailable");
    expect(view.errors).toContain("gateway_storage_database_unavailable");
  });
});
