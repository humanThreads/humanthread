import { createHash, randomBytes } from "node:crypto";
import { link, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const projectSlugPattern = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u;
const taskShortIdPattern = /^[A-Z][A-Z0-9]{1,31}\d+$/u;

export function resolveTaskPath(input: { projectSlug: string; taskShortId: string }, dataRoot = "/data"): string {
  if (!projectSlugPattern.test(input.projectSlug)) throw workspaceError("invalid_project_slug", "Worker task project slug is invalid");
  if (!taskShortIdPattern.test(input.taskShortId)) throw workspaceError("invalid_task_short_id", "Worker task short ID is invalid");
  const root = resolve(dataRoot);
  const taskPath = resolve(root, input.projectSlug, input.taskShortId);
  if (!taskPath.startsWith(`${root}/`)) throw workspaceError("invalid_task_path", "Worker task path escapes /data");
  return taskPath;
}

export async function withTaskWorkspaceLock<T>(input: {
  dataRoot: string;
  projectSlug: string;
  taskShortId: string;
  owner: string;
  operation: () => Promise<T>;
}): Promise<T> {
  const taskPath = resolveTaskPath(input, input.dataRoot);
  await mkdir(taskPath, { recursive: true, mode: 0o700 });
  const lockRoot = join(input.dataRoot, ".locks", input.projectSlug, input.taskShortId);
  const token = randomBytes(16).toString("hex");
  const ownerPath = join(lockRoot, "owner.json");
  await mkdir(lockRoot, { recursive: true, mode: 0o700 });
  const owner = {
    token,
    owner: input.owner,
    expiresAt: Date.now() + 120_000,
    released: false,
  };
  const temporary = join(lockRoot, `${token}.tmp`);
  await writeFile(temporary, JSON.stringify(owner), { mode: 0o600, flag: "wx" });
  try {
    let existing: { released?: boolean; expiresAt?: number } | null = null;
    try {
      existing = JSON.parse(await readFile(ownerPath, "utf8")) as { released?: boolean; expiresAt?: number };
    } catch (error) {
      if (!isMissing(error)) throw workspaceError("task_workspace_locked", "Worker task workspace lock is unreadable");
    }
    if (existing && !existing.released && (typeof existing.expiresAt !== "number" || existing.expiresAt > Date.now())) {
      throw workspaceError("task_workspace_locked", "Worker task workspace is held by another writer");
    }
    try {
      await link(temporary, ownerPath);
    } catch (error) {
      if (isAlreadyExists(error)) throw workspaceError("task_workspace_locked", "Worker task workspace is held by another writer");
      throw error;
    }
  } finally {
    await rm(temporary, { force: true });
  }

  try {
    return await input.operation();
  } finally {
    const releases = join(lockRoot, "releases");
    await mkdir(releases, { recursive: true, mode: 0o700 });
    const releasePath = join(releases, `${token}.json`);
    await writeFile(releasePath, JSON.stringify({
      token,
      owner: input.owner,
      released: true,
    }), { mode: 0o600 });
    const names = await readdir(releases);
    await Promise.all(names.filter((name) => name !== `${token}.json`).map((name) => rm(join(releases, name), { force: true })));
    await rm(ownerPath, { force: true });
  }
}

export function taskWorkspaceKey(input: { projectSlug: string; taskShortId: string }): string {
  return createHash("sha256").update(resolveTaskPath(input)).digest("hex");
}

function workspaceError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function isMissing(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

function isAlreadyExists(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "EEXIST");
}
