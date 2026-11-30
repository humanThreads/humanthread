import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { resolveTaskPath, withTaskWorkspaceLock } from "./workspace";

const paths: string[] = [];

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function dataRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "humanthread-worker-workspace-"));
  paths.push(root);
  return root;
}

describe("Worker task workspace", () => {
  it("resolves the one canonical task path and rejects traversal", async () => {
    const root = await dataRoot();

    expect(resolveTaskPath({ projectSlug: "humanthread", taskShortId: "HT100001" }, root))
      .toBe(`${root}/humanthread/HT100001`);
    expect(() => resolveTaskPath({ projectSlug: "../humanthread", taskShortId: "HT100001" }, root))
      .toThrow(/project slug/u);
    expect(() => resolveTaskPath({ projectSlug: "humanthread", taskShortId: "../HT100001" }, root))
      .toThrow(/task short ID/u);
  });

  it("rejects a second writer and allows the next owner after release", async () => {
    const root = await dataRoot();
    let releaseFirst!: () => void;
    const firstIsWriting = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let firstEntered!: () => void;
    const entered = new Promise<void>((resolve) => { firstEntered = resolve; });

    const first = withTaskWorkspaceLock({
      dataRoot: root,
      projectSlug: "humanthread",
      taskShortId: "HT100001",
      owner: "slot-a",
      operation: async () => {
        firstEntered();
        await firstIsWriting;
      },
    });
    await entered;

    await expect(withTaskWorkspaceLock({
      dataRoot: root,
      projectSlug: "humanthread",
      taskShortId: "HT100001",
      owner: "slot-b",
      operation: async () => undefined,
    })).rejects.toMatchObject({ code: "task_workspace_locked" });

    releaseFirst();
    await first;
    await expect(withTaskWorkspaceLock({
      dataRoot: root,
      projectSlug: "humanthread",
      taskShortId: "HT100001",
      owner: "slot-b",
      operation: async () => "resumed",
    })).resolves.toBe("resumed");
  });
});
