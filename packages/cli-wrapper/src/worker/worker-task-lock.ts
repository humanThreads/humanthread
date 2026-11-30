import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type WorkerTaskLock = (() => Promise<void>) & { renew?: () => Promise<void> };
const locked = () => Object.assign(new Error("Kubernetes task workspace is held by another active Worker"), { code: "task_workspace_locked" });
const stale = () => Object.assign(new Error("Task workspace ownership was superseded"), { code: "stale_lease" });
type Owner = { owner?: string; token?: string; expiresAt?: number; released?: boolean };

/**
 * Append-only ownership journal. link() atomically installs one complete next
 * revision without replacing an existing revision, including on shared NFS.
 * A paused old writer can only lose that conditional write; it cannot overwrite
 * a new owner. Release is a tombstone, never a directory removal (ABA safe).
 */
export async function acquireWorkerTaskLock(path: string, owner: string, now = Date.now): Promise<WorkerTaskLock> {
  const token = randomBytes(16).toString("hex");
  await mkdir(path, { recursive: true, mode: 0o700 });
  const readOwner = async (): Promise<{ revision: number; value: Owner | null }> => {
    const names = (await readdir(path)).filter((name) => /^revision-\d{16}\.json$/u.test(name)).sort();
    const latest = names.at(-1);
    if (latest) return { revision: Number(latest.slice(9, 25)), value: JSON.parse(await readFile(join(path, latest), "utf8")) as Owner };
    try { return { revision: 0, value: JSON.parse(await readFile(join(path, "owner.json"), "utf8")) as Owner }; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { revision: 0, value: null }; throw locked(); }
  };
  const update = async (action: "acquire" | "renew" | "release"): Promise<void> => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const current = await readOwner();
      if (action === "acquire") {
        if (current.value && !current.value.released && (typeof current.value.expiresAt !== "number" || current.value.expiresAt > now())) throw locked();
      } else if (current.value?.token !== token || current.value.released) {
        if (action === "release") return;
        throw stale();
      }
      const temporary = join(path, `${token}-${randomBytes(8).toString("hex")}.tmp`);
      const value: Owner = { owner, token, expiresAt: now() + 120_000, ...(action === "release" ? { released: true } : {}) };
      await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
      try {
        await link(temporary, join(path, `revision-${String(current.revision + 1).padStart(16, "0")}.json`));
        return;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      finally { await rm(temporary, { force: true }); }
    }
    throw locked();
  };
  await update("acquire");
  const release: WorkerTaskLock = () => update("release");
  release.renew = () => update("renew");
  return release;
}
