import { acquireWorkerTaskLock, type WorkerTaskLock } from "./worker-task-lock";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { access, chmod, mkdir, rename, rm, writeFile, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import type { WorkerExecutionSnapshot } from "./worker-runtime";
import { isValidWorkerBranchName, matchesWorkerBranchPattern } from "@humanthread/shared";

const execFileAsync = promisify(execFile);

function worktreeError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function validateRepositoryUrl(value: string): void {
  if (!value.trim() || value.length > 1_024 || /[\u0000-\u001f\u007f\s]/u.test(value)) {
    throw worktreeError("configuration_required", "Worker repository URL is invalid");
  }
  if (/^https?:\/\//u.test(value)) {
    let parsed: URL;
    try { parsed = new URL(value); } catch { throw worktreeError("configuration_required", "Worker repository URL is invalid"); }
    if (parsed.username || parsed.password) throw worktreeError("configuration_required", "Worker repository URL must not embed credentials");
    return;
  }
  if (/^file:\/\//u.test(value)) {
    try { new URL(value); } catch { throw worktreeError("configuration_required", "Worker repository URL is invalid"); }
    return;
  }
  if (/^ssh:\/\//u.test(value)) {
    let parsed: URL;
    try { parsed = new URL(value); } catch { throw worktreeError("configuration_required", "Worker repository URL is invalid"); }
    if (!parsed.hostname || parsed.username || parsed.password) {
      throw worktreeError("configuration_required", "Worker repository URL must not embed credentials");
    }
    return;
  }
  if (!/^(?:ssh:\/\/|git@[A-Za-z0-9.-]+:)[^\s]+$/u.test(value)) {
    throw worktreeError("configuration_required", "Worker repository URL must use HTTPS or SSH");
  }
}

function validateBranch(branch: string, allowedBranches: readonly string[]): void {
  if (!isValidWorkerBranchName(branch) || !allowedBranches.some((pattern) => matchesWorkerBranchPattern(branch, pattern))) {
    throw worktreeError("configuration_required", "Worker branch is outside the frozen branch policy");
  }
}

const GIT_ASKPASS_SCRIPT = `#!/bin/sh
set -eu
case "\${1:-}" in
  *Username*) printf '%s\\n' "$HT_GIT_USERNAME" ;;
  *) printf '%s\\n' "$HT_GIT_SECRET" ;;
esac
`;

export type WorkerWorktreePreparation = {
  cwd: string;
  gitEnvironment?: Record<string, string>;
  syncGit?: (input: { branch: string }) => Promise<WorkerGitSyncResult>;
  inspectDelivery?: () => Promise<WorkerDeliveryEvidence>;
  cleanup?: () => Promise<void>;
  renewLock?: () => Promise<void>;
};

export type WorkerGitSyncResult = {
  branch: string;
  sourceCommit: string;
  headCommit: string;
};

/**
 * Real worktree boundaries reported while preparing a task workspace. The
 * Worker runtime turns each one into a display-only phase frame; no repository
 * URL, credential or command line may be included.
 */
export type WorkerWorktreePhaseEvent = {
  phase: "git.fetch" | "worktree.prepare" | "checkout.verify";
  status: "running" | "succeeded" | "failed";
  action?: "create" | "reuse" | "reset";
  code?: string | null;
};

export type WorkerDeliveryEvidence = {
  branch: string;
  baseCommit: string | null;
  headCommit: string | null;
  remoteHeadCommit: string | null;
  commits: Array<{ sha: string; subject: string }>;
  changedFiles: string[];
  clean: boolean;
};

type WorktreeMetadata = {
  version: 1;
  cache: string;
  repositoryUrl: string;
  branch: string;
  identity: string;
  baseCommit: string | null;
  /**
   * Stable identity of the Loop run that owns this checkout. A task branch can
   * be shared (for example the `main` fallback when a task declares no branch),
   * so the repository URL and branch alone cannot prove that two assignments
   * belong to the same run. Without this guard a later run could reuse another
   * run's uncommitted output.
   */
  workspaceKey?: string;
};

/**
 * Status of the agent-visible workspace. The Worker keeps its own exclusive
 * lock inside the checkout, so that path must never count as uncommitted agent
 * output or as a delivery failure.
 */
const WORKTREE_STATUS_ARGUMENTS = (worktree: string): string[] => [
  "-C",
  worktree,
  "status",
  "--porcelain",
  "--",
  ".",
  ":(exclude).humanthread.lock",
];

function taskWorktreeKey(repositoryUrl: string, branch: string, workspaceKey?: string): string {
  const hash = createHash("sha256").update(repositoryUrl).update("\u0000").update(branch);
  if (workspaceKey !== undefined) hash.update("\u0000").update(workspaceKey);
  return hash.digest("hex");
}

function automaticGitIdentityEnvironment(environment: NodeJS.ProcessEnv): Record<string, string> {
  if (environment.GIT_AUTHOR_NAME?.trim() && environment.GIT_AUTHOR_EMAIL?.trim()) return {};
  return {
    GIT_AUTHOR_NAME: "HumanThread Worker",
    GIT_AUTHOR_EMAIL: "worker@humanthread.local",
    GIT_COMMITTER_NAME: "HumanThread Worker",
    GIT_COMMITTER_EMAIL: "worker@humanthread.local",
  };
}

function gitSyncEnvironment(
  environment: NodeJS.ProcessEnv,
  gitEnvironment: Record<string, string>,
): NodeJS.ProcessEnv {
  return { ...baseGitEnvironment(environment), ...gitEnvironment };
}

/**
 * Refresh the platform rule branch and apply its current rule files into the
 * task checkout. Rule files are read from the fetched source tree rather than
 * a single commit diff so checkout lag and multi-commit updates both converge.
 * A conflict is rolled back, leaving the pre-sync workspace intact.
 */
export async function syncWorkerGit(input: {
  worktree: string;
  cache: string;
  remoteUrl?: string;
  branch: string;
  environment: NodeJS.ProcessEnv;
  gitEnvironment?: Record<string, string>;
  executeGit?: (arguments_: string[], env?: NodeJS.ProcessEnv) => Promise<void>;
  captureGit?: (arguments_: string[], env?: NodeJS.ProcessEnv) => Promise<string>;
  readGitFile?: (arguments_: string[], env?: NodeJS.ProcessEnv) => Promise<string>;
  sleep?: (milliseconds: number) => Promise<void>;
}): Promise<WorkerGitSyncResult> {
  if (!isValidWorkerBranchName(input.branch)) {
    throw worktreeError("configuration_required", "Worker Git sync branch is invalid");
  }
  const environment = gitSyncEnvironment(input.environment, input.gitEnvironment ?? {});
  const identityEnvironment = automaticGitIdentityEnvironment(environment);
  const execute = async (arguments_: string[], env: NodeJS.ProcessEnv = environment): Promise<void> => {
    const commandEnvironment = { ...env, ...identityEnvironment };
    if (input.executeGit) {
      await input.executeGit(arguments_, commandEnvironment);
      return;
    }
    await execFileAsync("git", arguments_, {
      env: commandEnvironment,
      maxBuffer: 4 * 1024 * 1024,
    });
  };
  const capture = async (arguments_: string[], env: NodeJS.ProcessEnv = environment): Promise<string> => {
    const commandEnvironment = { ...env, ...identityEnvironment };
    if (input.captureGit) return input.captureGit(arguments_, commandEnvironment);
    const { stdout } = await execFileAsync("git", arguments_, {
      env: commandEnvironment,
      maxBuffer: 4 * 1024 * 1024,
    });
    return arguments_.includes("-z") ? stdout : stdout.trim();
  };
  const readGitFile = async (arguments_: string[], env: NodeJS.ProcessEnv = environment): Promise<string> => {
    const commandEnvironment = { ...env, ...identityEnvironment };
    if (input.readGitFile) return input.readGitFile(arguments_, commandEnvironment);
    return (await execFileAsync("git", arguments_, {
      env: commandEnvironment,
      maxBuffer: 4 * 1024 * 1024,
    })).stdout;
  };
  const remoteUrl = input.remoteUrl;
  if (remoteUrl) {
    await execute(["-C", input.cache, "remote", "set-url", "origin", remoteUrl]).catch(async () => {
      await execute(["-C", input.cache, "remote", "add", "origin", remoteUrl]);
    });
  }
  const sleep = input.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref?.();
  }));
  const maxFetchAttempts = 3;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await execute([
        "-C", input.cache,
        "fetch", "--prune", "--no-tags", "--refmap=", "origin",
        `+refs/heads/${input.branch}:refs/remotes/origin/${input.branch}`,
      ], environment);
      break;
    } catch (error) {
      if (attempt >= maxFetchAttempts || !isTransientGitTransportError(error)) throw error;
      await sleep(500 * 2 ** (attempt - 1));
    }
  }
  const sourceCommit = await capture([
    "-C", input.cache,
    "rev-parse", `refs/remotes/origin/${input.branch}`,
  ]);
  if (!/^[a-f0-9]{40,64}$/u.test(sourceCommit)) {
    throw worktreeError("git_sync_source_missing", "Worker Git sync source branch is unavailable");
  }
  const before = await capture(["-C", input.worktree, "rev-parse", "HEAD"]);
  // A stale task checkout must advance with the entire source commit. Copying
  // only its rules would manufacture divergence and leave the rules referring
  // to tools that are still missing from the old checkout.
  const canFastForward = before !== sourceCommit && await execute([
    "-C", input.worktree, "merge-base", "--is-ancestor", before, sourceCommit,
  ]).then(() => true).catch(() => false);
  if (canFastForward) {
    try {
      await execute(["-C", input.worktree, "merge", "--ff-only", sourceCommit]);
    } catch (error) {
      throw Object.assign(worktreeError(
        "git_sync_conflict",
        "Worker Git sync cannot fast-forward the source without overwriting local changes",
      ), { cause: error });
    }
  }
  if (before !== sourceCommit && !canFastForward) {
    const sourceRules = filterRuleTree(await capture([
      "-C", input.cache, "ls-tree", "-r", "-z", "--full-tree", "--name-only", sourceCommit,
    ]));
    const currentRules = filterRuleTree(await capture([
      "-C", input.worktree, "ls-tree", "-r", "-z", "--full-tree", "--name-only", before,
    ]));
    if (sourceRules === "") {
      throw worktreeError("git_sync_source_missing", "Worker Git sync source has no platform rule files");
    }
    const sourcePaths = parseGitTreePaths(sourceRules);
    const currentPaths = parseGitTreePaths(currentRules);
    const paths = [...new Set([...sourcePaths, ...currentPaths])];
    const dirtyRules = await capture([
      "-C", input.worktree,
      "status", "--porcelain", "--",
      ...paths,
    ]);
    if (dirtyRules !== "") {
      throw worktreeError("git_sync_conflict", "Worker Git sync cannot replace uncommitted platform rule changes");
    }
    try {
      // Git restores blobs and index modes without decoding binary resources
      // or dropping executable bits. Absent source paths are removed as well.
      await execute([
        "-C", input.worktree, "restore", "--source", sourceCommit,
        "--staged", "--worktree", "--", ...paths,
      ]);
      const stagedPaths = await capture([
        "-C", input.worktree, "diff", "--cached", "--name-only", "--", ...paths,
      ]);
      if (stagedPaths !== "") {
        await execute([
          "-C", input.worktree,
          "commit", "--no-verify", "--only", "-m",
          `chore(worker): sync platform rules from ${input.branch}`, "--", ...paths,
        ]);
      }
    } catch (error) {
      await execute([
        "-C", input.worktree, "restore", "--source", before,
        "--staged", "--worktree", "--", ...paths,
      ]).catch(() => undefined);
      const failure = worktreeError(
        "git_sync_conflict",
        "Worker Git sync could not merge the current platform rules without a conflict",
      );
      Object.assign(failure, { cause: error });
      throw failure;
    }
  }
  const sourceRules = filterRuleTree(await capture([
    "-C", input.cache, "ls-tree", "-r", "-z", "--full-tree", sourceCommit,
  ]));
  const headRules = filterRuleTree(await capture([
    "-C", input.worktree, "ls-tree", "-r", "-z", "--full-tree", "HEAD",
  ]));
  if (sourceRules !== headRules) {
    throw worktreeError("git_sync_not_applied", "Worker Git sync did not apply the current platform rules");
  }
  const headCommit = await capture(["-C", input.worktree, "rev-parse", "HEAD"]);
  return { branch: input.branch, sourceCommit, headCommit };
}

function filterRuleTree(output: string): string {
  return output.split("\0").filter((line) => {
    const path = line.replace(/^\d{6} (?:blob|tree|commit) [a-f0-9]+\t/u, "");
    return /(?:^|\/)(?:AGENTS|CLAUDE)\.md$/u.test(path)
      || path === "humanthread.yaml"
      || path === ".humanthread/CONFIGURATION.md"
      || path.startsWith(".humanthread/loops/")
      || path.startsWith(".humanthread/structure/")
      || path.startsWith(".agents/skills/");
  }).join("\0");
}

function parseGitTreePaths(output: string): string[] {
  return output.split("\0").filter(Boolean);
}

function baseGitEnvironment(environment: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of ["PATH", "LANG", "TZ"] as const) {
    const value = environment[key];
    if (value) result[key] = value;
  }
  return result;
}

function gitConfigEnvironment(stateDirectory: string): Record<string, string> {
  // Worker images mount the home directory read-only; keep repository trust
  // configuration on the writable worker state volume instead.
  return { GIT_CONFIG_GLOBAL: join(stateDirectory, "gitconfig") };
}

/**
 * Transient transport faults a retry can recover from. GitHub intermittently
 * resets TLS mid-fetch (`GnuTLS recv error (-110)`, empty reply, connection
 * reset) and DNS/connect timeouts also clear on their own. Permanent failures
 * such as bad credentials or a missing ref are deliberately excluded so we do
 * not retry work that can never succeed.
 */
const TRANSIENT_GIT_TRANSPORT_ERROR =
  /GnuTLS recv error|gnutls_handshake|TLS connection was non-properly terminated|SSL_ERROR_SYSCALL|OpenSSL SSL_read|LibreSSL SSL_read|Recv failure: Connection reset|Connection reset by peer|Empty reply from server|Operation timed out|Failed to connect to [^\s]+ port \d+|Could not resolve host|early EOF|RPC failed|HTTP\/[0-9.]+ [45][0-9]{2}/iu;

function isTransientGitTransportError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return TRANSIENT_GIT_TRANSPORT_ERROR.test(message);
}

function gitCommitIdentityEnvironment(environment: NodeJS.ProcessEnv): Record<string, string> {
  const authorName = environment.GIT_AUTHOR_NAME?.trim() ?? "";
  const authorEmail = environment.GIT_AUTHOR_EMAIL?.trim() ?? "";
  const committerName = environment.GIT_COMMITTER_NAME?.trim() ?? "";
  const committerEmail = environment.GIT_COMMITTER_EMAIL?.trim() ?? "";
  if ((!authorName && authorEmail) || (authorName && !authorEmail)) {
    throw worktreeError("configuration_required", "GIT_AUTHOR_NAME and GIT_AUTHOR_EMAIL must be configured together");
  }
  if ((!committerName && committerEmail) || (committerName && !committerEmail)) {
    throw worktreeError("configuration_required", "GIT_COMMITTER_NAME and GIT_COMMITTER_EMAIL must be configured together");
  }
  if (!authorName && (committerName || committerEmail)) {
    throw worktreeError("configuration_required", "Git committer identity requires a Git author identity");
  }
  if (!authorName) return {};
  return {
    GIT_AUTHOR_NAME: authorName,
    GIT_AUTHOR_EMAIL: authorEmail,
    GIT_COMMITTER_NAME: committerName || authorName,
    GIT_COMMITTER_EMAIL: committerEmail || authorEmail,
  };
}

function gitCredentialEnvironment(environment: NodeJS.ProcessEnv, askpassPath: string): Record<string, string> | null {
  const username = environment.HT_GIT_USERNAME?.trim() ?? "";
  const secret = environment.HT_GIT_SECRET?.trim()
    || environment.HT_GIT_TOKEN?.trim()
    || environment.HT_GIT_PASSWORD?.trim()
    || "";
  if (!username && !secret) return null;
  if (!username || !secret) {
    throw worktreeError("configuration_required", "HT_GIT_USERNAME and HT_GIT_SECRET must be configured together");
  }
  const result: Record<string, string> = {
    ...baseGitEnvironment(environment),
    GIT_ASKPASS: askpassPath,
    GIT_TERMINAL_PROMPT: "0",
    HT_GIT_USERNAME: username,
    HT_GIT_SECRET: secret,
  };
  return result;
}

export function createWorkerWorktreeManager(dependencies: {
  stateDirectory: string;
  runtime?: "docker" | "kubernetes";
  taskRoot?: string;
  acquireTaskLock?: (lockPath: string, owner: string) => Promise<WorkerTaskLock>;
  exists?: (path: string) => Promise<boolean>;
  mkdir?: (path: string) => Promise<void>;
  runGit?: (arguments_: string[], options?: { env: NodeJS.ProcessEnv }) => Promise<void>;
  writePrivateFile?: (path: string, content: string) => Promise<void>;
  readPrivateFile?: (path: string) => Promise<string>;
  removePath?: (path: string) => Promise<void>;
    captureGit?: (arguments_: string[], env: NodeJS.ProcessEnv) => Promise<string>;
    readGitFile?: (arguments_: string[], env: NodeJS.ProcessEnv) => Promise<string>;
    environment?: NodeJS.ProcessEnv;
    /** Injectable delay so retry tests do not wait on the real backoff. */
    sleep?: (milliseconds: number) => Promise<void>;
  }) {
  if (!dependencies.stateDirectory.startsWith("/")) {
    throw worktreeError("invalid_arguments", "Worker state directory must be absolute");
  }
  const exists = dependencies.exists ?? (async (path: string) => {
    try { await access(path); return true; } catch { return false; }
  });
  const makeDirectory = dependencies.mkdir ?? (async (path: string) => { await mkdir(path, { recursive: true, mode: 0o700 }); });
  const runGit = dependencies.runGit ?? (async (arguments_: string[], options?: { env: NodeJS.ProcessEnv }) => {
    await execFileAsync("git", arguments_, { maxBuffer: 4 * 1024 * 1024, ...(options ? { env: options.env } : {}) });
  });
  const writePrivateFile = dependencies.writePrivateFile ?? (async (path: string, content: string) => {
    await makeDirectory(dirname(path));
    await writeFile(path, content, { encoding: "utf8", mode: 0o700 });
    await chmod(path, 0o700);
  });
  const readPrivateFile = dependencies.readPrivateFile ?? ((path: string) => readFile(path, "utf8"));
  const removePath = dependencies.removePath ?? ((path: string) => rm(path, { recursive: true, force: true }));
  const environment = dependencies.environment ?? process.env;
  const runtime = dependencies.runtime ?? "docker";
  const acquireTaskLock = dependencies.acquireTaskLock ?? acquireWorkerTaskLock;

  const captureGitDefault = async (arguments_: string[], env: NodeJS.ProcessEnv): Promise<string> => {
    const result = await execFileAsync("git", arguments_, {
      env,
      maxBuffer: 4 * 1024 * 1024,
    });
    return result.stdout.trim();
  };
  const captureGit = dependencies.captureGit ?? captureGitDefault;
  const readGitFileDefault = async (arguments_: string[], env: NodeJS.ProcessEnv): Promise<string> => (
    await execFileAsync("git", arguments_, {
      env,
      maxBuffer: 4 * 1024 * 1024,
    })
  ).stdout;
  const readGitFile = dependencies.readGitFile ?? readGitFileDefault;
  const sleep = dependencies.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref?.();
  }));

  return {
    async prepare(input: {
      agentRunId: string;
      repository: NonNullable<WorkerExecutionSnapshot["repository"]>;
      workspaceKey?: string;
      assertActive?: () => void;
      onLockAcquired?: (renew: (() => Promise<void>) | undefined) => void;
      taskGit?: { taskId: string; shortId: string; baseBranch: string };
      environment?: NodeJS.ProcessEnv;
      reportPhase?: (event: WorkerWorktreePhaseEvent) => void | Promise<void>;
    }): Promise<WorkerWorktreePreparation> {
      input.assertActive?.();
      if (!/^[A-Za-z0-9:_-]{1,128}$/u.test(input.agentRunId)) {
        throw worktreeError("configuration_required", "Worker assignment ID is invalid");
      }
      validateRepositoryUrl(input.repository.url);
      validateBranch(input.repository.branch, input.repository.branchPolicy.allowedBranches);
      if (input.taskGit && (
        !input.taskGit.taskId.trim()
        || !/^[A-Z][A-Z0-9]{1,31}\d+$/u.test(input.taskGit.shortId)
        || input.taskGit.baseBranch !== "main"
        || input.repository.branch !== `task/${input.taskGit.shortId}`
      )) throw worktreeError("task_git_identity_invalid", "Worker task Git identity is invalid or inconsistent");
      const cacheId = createHash("sha256").update(input.repository.url).digest("hex");
      const repositoriesDirectory = join(dependencies.stateDirectory, "repositories");
      const worktreesDirectory = runtime === "kubernetes"
        ? (dependencies.taskRoot ?? join(dependencies.stateDirectory, "tasks"))
        : join(dependencies.stateDirectory, "worktrees");
      // A task's task branch is stable across attempts. Binding this directory
      // to a transient AgentRun made a cancelled attempt block the retry with a
      // second checkout of the same branch.
      const taskKey = taskWorktreeKey(input.repository.url, input.repository.branch, input.workspaceKey);
      const worktreeName = `task-${taskKey}`;
      const metadataPath = join(worktreesDirectory, `${worktreeName}.metadata.json`);
      const askpassPath = join(dependencies.stateDirectory, "git-askpass.sh");
      const cache = join(repositoriesDirectory, `${cacheId}.git`);
      const worktree = join(worktreesDirectory, worktreeName);
      const lockPath = join(worktreesDirectory, `task-${taskWorktreeKey(input.repository.url, input.repository.branch)}.humanthread.lock`);
      const legacyWorktree = join(worktreesDirectory, input.agentRunId);
      const legacyMetadataPath = join(worktreesDirectory, `${input.agentRunId}.metadata.json`);
      await Promise.all([makeDirectory(repositoriesDirectory), makeDirectory(worktreesDirectory)]);
      let heldTaskLock: WorkerTaskLock | null = null;
      if (runtime === "kubernetes") {
        for (let attempt = 0; ; attempt += 1) {
          input.assertActive?.();
          try { heldTaskLock = await acquireTaskLock(lockPath, input.agentRunId); break; }
          catch (error) {
            if (!error || typeof error !== "object" || Reflect.get(error, "code") !== "task_workspace_locked" || attempt >= 90) throw error;
            await sleep(1_000);
          }
        }
      }
      try {
      input.onLockAcquired?.(heldTaskLock?.renew);
      input.assertActive?.();
      // Keep ownership until each in-flight filesystem/Git operation settles.
      const fenced = <A extends unknown[], R>(operation: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
        input.assertActive?.();
        const value = await operation(...args);
        input.assertActive?.();
        return value;
      };
      const captureGit = fenced(dependencies.captureGit ?? captureGitDefault);
      const readGitFile = fenced(dependencies.readGitFile ?? readGitFileDefault);
      const removePath = fenced(dependencies.removePath ?? ((path: string) => rm(path, { recursive: true, force: true })));
      if (runtime === "kubernetes") {
        const legacyLock = join(worktree, ".humanthread.lock/owner.json");
        for (let attempt = 0; await exists(legacyLock); attempt += 1) {
          input.assertActive?.();
          const previous = JSON.parse(await readPrivateFile(legacyLock)) as { expiresAt?: number };
          if (typeof previous.expiresAt === "number" && previous.expiresAt <= Date.now()) break;
          if (attempt >= 90) throw worktreeError("task_workspace_locked", "Legacy task workspace is still occupied");
          await sleep(1_000);
        }
      }
      const executionEnvironment = { ...environment, ...(input.environment ?? {}) };
      const gitIdentity = gitCommitIdentityEnvironment(executionEnvironment);
      const gitCredentials = gitCredentialEnvironment(executionEnvironment, askpassPath);
      const gitTransport = gitCredentials ?? (/^https?:\/\//u.test(input.repository.url)
        ? { GIT_TERMINAL_PROMPT: "0" }
        : {});
      const gitEnvironment = {
        ...gitConfigEnvironment(dependencies.stateDirectory),
        ...gitIdentity,
        ...gitTransport,
      };
      if (gitCredentials) await writePrivateFile(askpassPath, GIT_ASKPASS_SCRIPT);
      const executeGit = fenced((arguments_: string[], env: NodeJS.ProcessEnv = gitEnvironment) => runGit(arguments_, { env }));
      // NFS can map newly created directories to a different owner. Trust only
      // this validated, deterministic path before any reuse or ancestry query.
      await executeGit(["config", "--global", "--add", "safe.directory", worktree]);
      const reportPhase = async (event: WorkerWorktreePhaseEvent): Promise<void> => {
        try {
          await input.reportPhase?.(event);
        } catch {
          // Phase reporting is observability only and must never fail a
          // worktree preparation that is otherwise healthy.
        }
      };
      const identity = createHash("sha256").update(JSON.stringify({
        authorName: gitIdentity.GIT_AUTHOR_NAME ?? "",
        authorEmail: gitIdentity.GIT_AUTHOR_EMAIL ?? "",
        committerName: gitIdentity.GIT_COMMITTER_NAME ?? "",
        committerEmail: gitIdentity.GIT_COMMITTER_EMAIL ?? "",
      })).digest("hex");
      const cleanupExisting = async () => {
        // A task branch is shared by every stage of the same Loop run. Earlier
        // stages legitimately finish with uncommitted output (planning files,
        // drafts, reports) before a later stage commits. Removing the worktree
        // here deleted that output and made the next stage observe an empty
        // workspace, so preserve anything that still holds local work.
        const localWork = await captureGit(
          WORKTREE_STATUS_ARGUMENTS(worktree),
          { ...environment, ...gitEnvironment },
        ).catch(() => "");
        if (localWork !== "") {
          const preserved = `${worktree}-preserved-${Date.now()}`;
          try {
            await executeGit(["--git-dir", cache, "worktree", "move", worktree, preserved]);
          } catch (error) {
            const registered = await captureGit(
              ["--git-dir", cache, "worktree", "list", "--porcelain"],
              { ...environment, ...gitEnvironment },
            );
            if (registered.split("\n").includes(`worktree ${worktree}`)) throw error;
            // A persistent task volume can retain the checkout while the bare
            // cache loses its administrative record. Git cannot move an
            // unregistered worktree, but a filesystem rename safely frees the
            // canonical path while preserving every planning artifact.
            await rename(worktree, preserved);
          }
          await removePath(metadataPath).catch(() => undefined);
          return;
        }
        await executeGit(["--git-dir", cache, "worktree", "remove", "--force", worktree]).catch(() => undefined);
        await removePath(worktree).catch(() => undefined);
        await removePath(metadataPath).catch(() => undefined);
      };
      const cleanupLegacy = async () => {
        await executeGit(["--git-dir", cache, "worktree", "remove", "--force", legacyWorktree]).catch(() => undefined);
        await removePath(legacyWorktree).catch(() => undefined);
        await removePath(legacyMetadataPath).catch(() => undefined);
      };
      const fetchTaskBranch = async (branch = input.repository.branch): Promise<string> => {
        let fetchedRef = `origin/${branch}`;
        // GitHub intermittently resets TLS mid-fetch. Without a retry a single
        // transient reset fails the whole assignment, which is exactly the
        // `GnuTLS recv error (-110)` failure operators saw. Retry only
        // transport faults, with bounded exponential backoff, so credentials
        // and missing-ref errors still fail fast.
        const maxFetchAttempts = 3;
        try {
          await reportPhase({ phase: "git.fetch", status: "running" });
          for (let attempt = 1; ; attempt += 1) {
            try {
              await executeGit([
                "-C", cache,
                "fetch", "--prune", "--no-tags", "--refmap=", "origin",
                `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
              ]);
              break;
            } catch (error) {
              if (attempt >= maxFetchAttempts || !isTransientGitTransportError(error)) throw error;
              await sleep(500 * 2 ** (attempt - 1));
            }
          }
        } catch (error) {
          await reportPhase({
            phase: "git.fetch",
            status: "failed",
            code: error && typeof error === "object" && typeof Reflect.get(error, "code") === "string"
              ? String(Reflect.get(error, "code"))
              : "git_fetch_failed",
          });
          const errorText = error instanceof Error ? error.message : String(error);
          if (!input.taskGit && /couldn't find remote ref|remote ref does not exist|no such remote ref/u.test(errorText)) {
            await executeGit(["-C", cache, "fetch", "--prune", "--no-tags", "--refmap=", "origin", "+refs/heads/*:refs/remotes/origin/*"]);
            for (const candidate of ["main", "master"]) {
              const ref = `refs/remotes/origin/${candidate}`;
              const commit = await captureGit(["--git-dir", cache, "rev-parse", ref], { ...environment, ...gitEnvironment }).catch(() => "");
              if (commit) {
                fetchedRef = `origin/${candidate}`;
                await reportPhase({ phase: "git.fetch", status: "succeeded" });
                return fetchedRef;
              }
            }
            throw worktreeError("configuration_required", "Worker repository has no usable default base branch");
          }
          if (!/refusing to fetch into branch|checked out at/u.test(errorText)) throw error;
          // A checked-out branch is not a cross-run lock. The platform claim
          // serializes one task, while this stable task path is the shared
          // retry boundary. Never remove it from a fetch error: doing so can
          // discard committed progress and race an active assignment. Cache
          // migration and legacy-path cleanup happen in the explicit
          // registration reconciliation below.
          throw error;
        }
        if (input.taskGit && branch === "main") {
          const env = { ...environment, ...gitEnvironment };
          const localMain = await captureGit(["--git-dir", cache, "rev-parse", "refs/heads/main"], env).catch(() => "");
          const remoteMain = await captureGit(["--git-dir", cache, "rev-parse", "refs/remotes/origin/main"], env);
          if (localMain !== remoteMain) {
            const registrations = await captureGit(["--git-dir", cache, "worktree", "list", "--porcelain"], env);
            if (registrations.split("\n").includes("branch refs/heads/main")) {
              throw worktreeError("task_git_main_checked_out", "Cached main needs updating but is checked out in another worktree");
            }
            await executeGit(["-C", cache, "fetch", "--no-tags", "--refmap=", "origin", "refs/heads/main:refs/heads/main"]);
            const synchronized = await captureGit(["--git-dir", cache, "rev-parse", "refs/heads/main"], env);
            if (synchronized !== remoteMain) throw worktreeError("task_git_main_mismatch", "Cached main does not match the fetched origin/main");
          }
        }
        await reportPhase({ phase: "git.fetch", status: "succeeded" });
        return fetchedRef;
      };
      if (await exists(cache)) {
        await executeGit(["--git-dir", cache, "config", "remote.origin.mirror", "false"]);
        await executeGit(["--git-dir", cache, "config", "--replace-all", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
        await executeGit(["--git-dir", cache, "worktree", "prune", "--expire=now"]);
      }
      if (!await exists(worktree) && await exists(legacyWorktree) && await exists(cache)) {
        const registered = await captureGit(["--git-dir", cache, "worktree", "list", "--porcelain"], { ...environment, ...gitEnvironment }).catch(() => "");
        const legacyEntry = registered.split("\n\n").find((entry) =>
          entry.includes(`worktree ${legacyWorktree}`) && entry.includes(`branch refs/heads/${input.repository.branch}`));
        if (legacyEntry) {
          await executeGit(["--git-dir", cache, "worktree", "move", legacyWorktree, worktree]);
          const legacyMetadata = await readPrivateFile(legacyMetadataPath).catch(() => null);
          if (legacyMetadata !== null) {
            await writePrivateFile(metadataPath, legacyMetadata);
            await removePath(legacyMetadataPath).catch(() => undefined);
          }
        } else {
          // A missing Git registration cannot represent a live attached
          // worktree. Remove only that legacy orphan before creating the
          // stable task directory below.
          await cleanupLegacy();
        }
      }
      if (await exists(worktree)) {
        // Refresh the exact tracking ref before inspecting reuse metadata. A
        // fetch failure is an infrastructure error, not evidence that this
        // task worktree is disposable; let it propagate without cleanup.
        await fetchTaskBranch(input.taskGit?.baseBranch ?? input.repository.branch);
        let reusable = false;
        let reusableMetadata: Partial<WorktreeMetadata> | null = null;
        let workspaceStatus = "";
        try {
          const parsed = JSON.parse(await readPrivateFile(metadataPath)) as Partial<WorktreeMetadata>;
          const registered = await captureGit(["--git-dir", cache, "worktree", "list", "--porcelain"], { ...environment, ...gitEnvironment });
          workspaceStatus = await captureGit(WORKTREE_STATUS_ARGUMENTS(worktree), { ...environment, ...gitEnvironment });
          const remoteHead = await captureGit([
            "--git-dir", cache,
            "rev-parse", `refs/remotes/origin/${input.repository.branch}`,
          ], { ...environment, ...gitEnvironment }).catch(() => "");
          const head = await captureGit(["-C", worktree, "rev-parse", "HEAD"], { ...environment, ...gitEnvironment }).catch(() => "");
          const baseIsAncestor = !parsed.baseCommit || !head
            ? false
            : await captureGit(["-C", worktree, "merge-base", "--is-ancestor", parsed.baseCommit, "HEAD"], { ...environment, ...gitEnvironment })
              .then(() => true)
              .catch(() => false);
          const attachedBranch = input.taskGit
            ? await captureGit(["-C", worktree, "branch", "--show-current"], { ...environment, ...gitEnvironment })
            : null;
          const sameTaskRun = input.taskGit !== undefined && input.workspaceKey !== undefined
            && parsed.workspaceKey === input.workspaceKey && attachedBranch === input.repository.branch;
          reusable = parsed.version === 1
            && parsed.cache === cache
            && parsed.repositoryUrl === input.repository.url
            && parsed.branch === input.repository.branch
            && parsed.identity === identity
            // An unowned legacy checkout cannot prove which task produced its
            // local files. Rebuild it once instead of adopting another Run's work.
            && parsed.workspaceKey === input.workspaceKey
            && (typeof parsed.baseCommit === "string" || parsed.baseCommit === null)
            && baseIsAncestor
            && (sameTaskRun || (Boolean(remoteHead) && (parsed.baseCommit === remoteHead || (input.workspaceKey !== undefined
              && await captureGit(["-C", worktree, "merge-base", "--is-ancestor", remoteHead, "HEAD"], { ...environment, ...gitEnvironment })
                .then(() => true).catch(() => false)))))
            && registered.includes(`worktree ${worktree}`);
          // Uncommitted files are expected here: a stage may legitimately
          // leave drafts, reports or planning files for the next stage while
          // Git delivery is not required. Reusing the directory is what keeps
          // that work visible; dirtiness is reported later as delivery
          // evidence rather than treated as a reason to discard the workspace.
        if (reusable) reusableMetadata = parsed;
        } catch {
          reusable = false;
        }
        if (reusable) {
          await reportPhase({
            phase: "worktree.prepare",
            status: "succeeded",
            action: "reuse",
            code: workspaceStatus === "" ? null : "workspace_dirty",
          });
          const releaseTaskLock = heldTaskLock;
          await executeGit(["config", "--global", "--add", "safe.directory", worktree]);
          await reportPhase({ phase: "checkout.verify", status: "succeeded" });
          return {
            cwd: worktree,
            ...(releaseTaskLock ? { cleanup: releaseTaskLock, renewLock: releaseTaskLock.renew } : {}),
            ...(gitEnvironment ? { gitEnvironment } : {}),
            syncGit: async ({ branch }) => syncWorkerGit({
              worktree,
              cache,
              remoteUrl: input.repository.url,
              branch,
              environment: executionEnvironment,
              gitEnvironment,
              executeGit: (arguments_, env) => env ? executeGit(arguments_, env) : executeGit(arguments_),
              captureGit: (arguments_, env) => captureGit(arguments_, env ?? { ...environment, ...gitEnvironment }),
              readGitFile: (arguments_, env) => readGitFile(arguments_, env ?? { ...environment, ...gitEnvironment }),
            }),
            inspectDelivery: async () => {
              const runtimeEnvironment = { ...environment, ...gitEnvironment };
              await executeGit([
                "-C", worktree,
                "push", "origin", `HEAD:refs/heads/${input.repository.branch}`,
              ]);
              await captureGit(["-C", cache, "fetch", "--prune", "origin", `+refs/heads/${input.repository.branch}:refs/remotes/origin/${input.repository.branch}`], runtimeEnvironment);
              const baseCommit = reusableMetadata?.baseCommit ?? null;
              const [headCommit, remoteHeadCommit, commitLines, changedFiles, porcelain] = await Promise.all([
                captureGit(["-C", worktree, "rev-parse", "HEAD"], runtimeEnvironment).catch(() => ""),
                captureGit(["-C", worktree, "rev-parse", `refs/remotes/origin/${input.repository.branch}`], runtimeEnvironment).catch(() => ""),
                baseCommit ? captureGit(["-C", worktree, "log", "--format=%H%x09%s", `${baseCommit}..HEAD`], runtimeEnvironment).catch(() => "") : Promise.resolve(""),
                baseCommit ? captureGit(["-C", worktree, "diff", "--name-only", `${baseCommit}..HEAD`], runtimeEnvironment).catch(() => "") : Promise.resolve(""),
                captureGit(WORKTREE_STATUS_ARGUMENTS(worktree), runtimeEnvironment).catch(() => ""),
              ]);
              return { branch: input.repository.branch, baseCommit, headCommit: headCommit || null, remoteHeadCommit: remoteHeadCommit || null, commits: commitLines.split("\n").flatMap((line) => { const [sha, subject = ""] = line.split("\t", 2); return sha ? [{ sha, subject }] : []; }).slice(0, 100), changedFiles: changedFiles.split("\n").filter(Boolean).slice(0, 500), clean: porcelain === "" };
            },
          };
        }
        await cleanupExisting();
        await reportPhase({ phase: "worktree.prepare", status: "succeeded", action: "reset" });
      }
      if (!await exists(cache)) await executeGit(["clone", "--bare", "--", input.repository.url, cache]);
      await executeGit(["config", "--global", "--add", "safe.directory", cache]);
      // Early Worker images used `clone --mirror`, whose persisted refspec
      // maps remote heads directly onto refs/heads/*. Migrate that cache on
      // every use before fetch so an old worktree cannot block a new run.
      await executeGit(["--git-dir", cache, "config", "remote.origin.mirror", "false"]);
      await executeGit([
        "--git-dir", cache,
        "config", "--replace-all", "remote.origin.fetch",
        "+refs/heads/*:refs/remotes/origin/*",
      ]);
      // Remove registrations for worktrees whose directories disappeared
      // while the persistent cache volume survived an older assignment.
      // This keeps stale administrative metadata from blocking later fetches.
      await executeGit(["--git-dir", cache, "worktree", "prune", "--expire=now"]);
      // A bare cache can have several worktrees on the same task branch. Fetching
      // into refs/heads/<branch> is rejected while any of those worktrees is
      // checked out, so update only the remote-tracking ref and create each
      // assignment worktree from that immutable fetch result.
      const fetchedRef = input.taskGit
        ? await fetchTaskBranch(input.taskGit.baseBranch)
        : await fetchTaskBranch();
      await reportPhase({ phase: "worktree.prepare", status: "running", action: "create" });
      let baseCommit = await Promise.resolve(captureGit([
        "--git-dir", cache,
        "rev-parse", fetchedRef.replace(/^origin\//u, "refs/remotes/origin/"),
      ], { ...environment, ...gitEnvironment })).then((value) => value ?? "").catch(() => "");
      // Task assignments stay attached to their canonical branch. Legacy
      // assignments retain the detached checkout compatibility path.
      if (input.taskGit) {
        let remoteTaskCommit = "";
        try {
          await executeGit(["-C", cache, "fetch", "--no-tags", "--refmap=", "origin", `+refs/heads/${input.repository.branch}:refs/remotes/origin/${input.repository.branch}`]);
          remoteTaskCommit = await captureGit(["--git-dir", cache, "rev-parse", `refs/remotes/origin/${input.repository.branch}`], { ...environment, ...gitEnvironment });
        } catch (error) {
          if (!/couldn't find remote ref|remote ref does not exist|no such remote ref/u.test(error instanceof Error ? error.message : String(error))) throw error;
        }
        const localRef = `refs/heads/${input.repository.branch}`;
        const local = await captureGit(["--git-dir", cache, "rev-parse", "--verify", localRef], { ...environment, ...gitEnvironment }).catch(() => "");
        if (local) {
          const registered = await captureGit(["--git-dir", cache, "worktree", "list", "--porcelain"], { ...environment, ...gitEnvironment });
          for (const entry of registered.split("\n\n")) {
            if (!entry.split("\n").includes(`branch ${localRef}`)) continue;
            const previous = entry.split("\n").find((line) => line.startsWith("worktree "))?.slice(9);
            if (!previous || previous === worktree) continue;
            const previousSidecar = `${previous}.humanthread.lock/owner.json`;
            if (await exists(previousSidecar)) {
              const lock = JSON.parse(await readPrivateFile(previousSidecar)) as { expiresAt?: number };
              if (typeof lock.expiresAt !== "number" || lock.expiresAt > Date.now()) throw worktreeError("task_workspace_locked", "The task branch is held by an active Run");
            }
            if (await exists(join(previous, ".humanthread.lock"))) {
              let active = true;
              try {
                const lock = JSON.parse(await readPrivateFile(join(previous, ".humanthread.lock/owner.json"))) as { expiresAt?: number };
                active = typeof lock.expiresAt !== "number" || lock.expiresAt > Date.now();
              } catch { /* An unreadable lock is still occupied. */ }
              if (active) throw worktreeError("task_workspace_locked", "The task branch is held by an active Run");
            }
            // Detaching preserves the previous commit and dirty files in place.
            // Only the canonical branch moves to the new Run's clean checkout.
            // A retained NFS checkout can have a different owner; a quarantine
            // rename also invalidates its original exact-path trust entry.
            await executeGit(["config", "--global", "--add", "safe.directory", previous]);
            await executeGit(["-C", previous, "checkout", "--detach"]);
          }
          // Never reset a previous Run's commits or move a branch underneath
          // another attached worktree. Git rejects an occupied branch here.
          await executeGit(["--git-dir", cache, "worktree", "add", worktree, input.repository.branch]);
          baseCommit = local;
          if (remoteTaskCommit && remoteTaskCommit !== local) {
            const isAncestor = (ancestor: string, descendant: string) => captureGit(
              ["-C", worktree, "merge-base", "--is-ancestor", ancestor, descendant],
              { ...environment, ...gitEnvironment },
            ).then(() => true).catch((error: unknown) => {
              // Exit 1 means "not an ancestor". Ownership, IO and repository
              // errors must retain their cause instead of becoming divergence.
              if (error && typeof error === "object" && Reflect.get(error, "code") === 1) return false;
              throw error;
            });
            if (!await isAncestor(remoteTaskCommit, "HEAD")) {
              if (!await isAncestor("HEAD", remoteTaskCommit)) {
                throw worktreeError("task_git_branch_diverged", "Local and remote task commits cannot be safely fast-forwarded");
              }
              await executeGit(["-C", worktree, "merge", "--ff-only", remoteTaskCommit]);
              baseCommit = remoteTaskCommit;
            }
          }
        } else {
          await executeGit([
            "--git-dir", cache, "worktree", "add", "--no-track",
            "-b", input.repository.branch, worktree, remoteTaskCommit || fetchedRef,
          ]);
          if (remoteTaskCommit) baseCommit = remoteTaskCommit;
        }
      } else {
        // A persistent cache can still have the task branch attached in an
        // older worktree; the assignment is pinned to the fetched task ref.
        await executeGit(["--git-dir", cache, "worktree", "add", "--force", "--detach", worktree, fetchedRef]);
      }
      const checkedOutCommit = await captureGit(["-C", worktree, "rev-parse", "HEAD"], { ...environment, ...gitEnvironment }).catch(() => "");
      if (baseCommit && checkedOutCommit && checkedOutCommit !== baseCommit) {
        await reportPhase({
          phase: "checkout.verify",
          status: "failed",
          code: "worktree_checkout_mismatch",
        });
        await cleanupExisting();
        throw worktreeError("worktree_checkout_mismatch", "Worker worktree checkout does not match the fetched task branch");
      }
      await reportPhase({ phase: "checkout.verify", status: "succeeded" });
      await reportPhase({ phase: "worktree.prepare", status: "succeeded", action: "create" });
      const metadata: WorktreeMetadata = {
        version: 1,
        cache,
        repositoryUrl: input.repository.url,
        branch: input.repository.branch,
        identity,
        baseCommit: baseCommit || null,
        ...(input.workspaceKey === undefined ? {} : { workspaceKey: input.workspaceKey }),
      };
      // A successful real `git worktree add` creates this directory. Keep the
      // metadata sidecar coupled to that fact so an interrupted add is never
      // later treated as a reusable assignment.
      if (await exists(worktree)) {
        await writePrivateFile(metadataPath, JSON.stringify(metadata)).catch((error: unknown) => {
          // Metadata is an optimization for safe reuse. A virtualized or
          // read-only state volume must fall back to fresh cleanup next time,
          // but it must not discard a successfully-created worktree now.
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
      }
      // The NFS volume can retain a numeric owner that differs from the
      // container UID. Codex invokes Git from the attached worktree, so trust
      // the exact validated path as well as the bare cache.
      await executeGit(["config", "--global", "--add", "safe.directory", worktree]);
      const releaseTaskLock = heldTaskLock;
      return {
        cwd: worktree,
        ...(releaseTaskLock ? { cleanup: releaseTaskLock, renewLock: releaseTaskLock.renew } : {}),
        ...(gitEnvironment ? { gitEnvironment } : {}),
        syncGit: async ({ branch }) => syncWorkerGit({
          worktree,
          cache,
          remoteUrl: input.repository.url,
          branch,
          environment: executionEnvironment,
          gitEnvironment,
          executeGit: (arguments_, env) => env ? executeGit(arguments_, env) : executeGit(arguments_),
          captureGit: (arguments_, env) => captureGit(arguments_, env ?? { ...environment, ...gitEnvironment }),
          readGitFile: (arguments_, env) => readGitFile(arguments_, env ?? { ...environment, ...gitEnvironment }),
        }),
        inspectDelivery: async () => {
          // Fetch again after Codex exits. A local commit is not a deliverable
          // until the task branch's remote-tracking ref contains it.
          const runtimeEnvironment = { ...environment, ...gitEnvironment };
          await executeGit([
            "-C", worktree,
            "push", "origin", `HEAD:refs/heads/${input.repository.branch}`,
          ]);
          await captureGit([
            "-C", cache,
            "fetch", "--prune", "origin",
            `+refs/heads/${input.repository.branch}:refs/remotes/origin/${input.repository.branch}`,
          ], runtimeEnvironment);
          const [headCommit, remoteHeadCommit, commitLines, changedFiles, porcelain] = await Promise.all([
            captureGit(["-C", worktree, "rev-parse", "HEAD"], runtimeEnvironment).catch(() => ""),
            captureGit(["-C", worktree, "rev-parse", `refs/remotes/origin/${input.repository.branch}`], runtimeEnvironment).catch(() => ""),
            baseCommit ? captureGit(["-C", worktree, "log", "--format=%H%x09%s", `${baseCommit}..HEAD`], runtimeEnvironment).catch(() => "") : Promise.resolve(""),
            baseCommit ? captureGit(["-C", worktree, "diff", "--name-only", `${baseCommit}..HEAD`], runtimeEnvironment).catch(() => "") : Promise.resolve(""),
            captureGit(WORKTREE_STATUS_ARGUMENTS(worktree), runtimeEnvironment).catch(() => ""),
          ]);
          return {
            branch: input.repository.branch,
            baseCommit: baseCommit || null,
            headCommit: headCommit || null,
            remoteHeadCommit: remoteHeadCommit || null,
            commits: commitLines.split("\n").flatMap((line) => {
              const [sha, subject = ""] = line.split("\t", 2);
              return sha ? [{ sha, subject }] : [];
            }).slice(0, 100),
            changedFiles: changedFiles.split("\n").filter(Boolean).slice(0, 500),
            clean: porcelain === "",
          };
        },
        // The stable task path is retained after every attempt. Reuse or
        // rebuild is decided at the next prepare call from Git state, never
        // from a transient AgentRun-specific cleanup lock.
      };
      } catch (error) {
        await heldTaskLock?.().catch(() => undefined);
        throw error;
      }
    },
  };
}
