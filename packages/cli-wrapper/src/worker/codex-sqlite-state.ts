import { copyFile, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireWorkerTaskLock } from "./worker-task-lock";

type SqliteDatabase = { exec(sql: string): void; prepare(sql: string): { all(): Record<string, unknown>[] }; close(): void };
type SqliteModule = { DatabaseSync: new (path: string) => SqliteDatabase; backup(db: SqliteDatabase, path: string): Promise<void> };
const stateError = () => Object.assign(new Error("Codex SQLite state is corrupt; original state retained for recovery"), { code: "provider_state_corrupt" });

/** Shared storage holds immutable, checkpointed snapshots only; WAL/SHM stay local. */
export async function prepareCodexSqliteState(home: string): Promise<{ directory: string; close(): Promise<void> }> {
  const lockPath = join(home, ".sqlite-snapshot-lock");
  const lock = await acquireWorkerTaskLock(lockPath, "codex-sqlite");
  let revision: string;
  let directory: string;
  const snapshots = join(home, "sqlite-snapshots");
  try {
    const revisions = (await readdir(lockPath)).filter((name) => /^revision-\d{16}\.json$/u.test(name)).sort();
    revision = revisions.at(-1)!.slice(9, 25);
    directory = await mkdtemp(join(tmpdir(), "ht-codex-sqlite-"));
  } catch (error) { await lock(); throw error; }
  let leaseFailure: unknown;
  let renewing = Promise.resolve();
  const timer = setInterval(() => {
    renewing = renewing.then(async () => { try { await lock.renew?.(); } catch (error) { leaseFailure = error; } });
  }, 20_000);
  timer.unref?.();
  const assertOwned = async () => { await renewing; if (leaseFailure) throw leaseFailure; await lock.renew?.(); };
  const sqliteModule = "node:sqlite";
  let sqlite: SqliteModule;
  const check = (path: string): SqliteDatabase => {
    let db: SqliteDatabase | undefined;
    try {
      db = new sqlite.DatabaseSync(path);
      const rows = db.prepare("PRAGMA quick_check(1)").all();
      if (rows.length !== 1 || Object.values(rows[0]!)[0] !== "ok") throw stateError();
      return db;
    } catch { db?.close(); throw stateError(); }
  };
  try {
    sqlite = await import(sqliteModule) as SqliteModule;
    await mkdir(snapshots, { recursive: true, mode: 0o700 });
    const complete = (await readdir(snapshots)).filter((name) => /^snapshot-\d{16}$/u.test(name)).sort();
    const source = complete.length ? join(snapshots, complete.at(-1)!) : home;
    // Legacy state is copied without opening SQLite on NFS, including uncheckpointed WAL.
    for (const name of (await readdir(source)).filter((name) => /\.sqlite(?:-wal)?$/u.test(name))) {
      await copyFile(join(source, name), join(directory, name));
    }
    for (const name of (await readdir(directory)).filter((name) => name.endsWith(".sqlite"))) check(join(directory, name)).close();
    await assertOwned();
  } catch (error) {
    clearInterval(timer); await renewing;
    try { await rm(directory, { recursive: true, force: true }); } finally { await lock(); }
    throw error;
  }
  let closing: Promise<void> | undefined;
  return {
    directory,
    close() {
      closing ??= (async () => {
        let pending: string | undefined;
        let saved = false;
        try {
          await assertOwned();
          pending = await mkdtemp(join(snapshots, `.pending-${revision}-`));
          for (const name of (await readdir(directory)).filter((name) => name.endsWith(".sqlite"))) {
            const db = check(join(directory, name));
            try {
              const checkpoint = join(directory, `.snapshot-${name}`);
              await sqlite.backup(db, checkpoint);
              await copyFile(checkpoint, join(pending, name));
              await rm(checkpoint);
            } finally { db.close(); }
          }
          await assertOwned();
          await rename(pending, join(snapshots, `snapshot-${revision}`));
          saved = true;
        } finally {
          clearInterval(timer); await renewing;
          try { if (saved) {
            if (pending) await rm(pending, { recursive: true, force: true });
            await rm(directory, { recursive: true, force: true });
          } } finally { await lock(); }
        }
      })();
      return closing;
    },
  };
}
