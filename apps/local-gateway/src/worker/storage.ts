import { lstat } from "node:fs/promises";

export type StorageProbe = { ok: true } | { ok: false; reason: "storage_unavailable" };

export interface PosixDataStorage {
  probe(): Promise<StorageProbe>;
  enterMaintenance(): Promise<void>;
  remount(): Promise<void>;
}

export function createPosixDataStorage(input: {
  dataRoot: string;
  isMounted: () => Promise<boolean>;
  remount: () => Promise<void>;
}): PosixDataStorage {
  let maintenance = false;
  return {
    async probe() {
      if (maintenance) return { ok: false, reason: "storage_unavailable" };
      try {
        const directory = await lstat(input.dataRoot);
        if (!directory.isDirectory() || directory.isSymbolicLink() || !(await input.isMounted())) {
          return { ok: false, reason: "storage_unavailable" };
        }
        return { ok: true };
      } catch {
        return { ok: false, reason: "storage_unavailable" };
      }
    },
    async enterMaintenance() {
      maintenance = true;
    },
    async remount() {
      await input.remount();
      const directory = await lstat(input.dataRoot);
      if (!directory.isDirectory() || directory.isSymbolicLink() || !(await input.isMounted())) {
        throw Object.assign(new Error("Worker /data remount did not become available"), { code: "storage_unavailable" });
      }
      maintenance = false;
    },
  };
}
