import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createPosixDataStorage } from "./storage";

const paths: string[] = [];

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("Worker /data storage", () => {
  it("checks the mounted POSIX data root and resumes readiness after remount", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-worker-storage-"));
    paths.push(root);
    let mounted = false;
    const storage = createPosixDataStorage({
      dataRoot: root,
      isMounted: async () => mounted,
      remount: async () => { mounted = true; },
    });

    expect(await storage.probe()).toEqual({ ok: false, reason: "storage_unavailable" });
    await storage.enterMaintenance();
    mounted = true;
    await storage.remount();
    expect(await storage.probe()).toEqual({ ok: true });
  });
});
