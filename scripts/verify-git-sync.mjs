import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export class GitSyncError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "GitSyncError";
    this.code = code;
  }
}

export async function verifyGitSync({
  cwd = process.cwd(),
  remote = "origin",
  autoPushNewBranch = false,
  git = runGit(cwd),
} = {}) {
  const status = (await git(["status", "--porcelain=v1", "--untracked-files=all"])).trim();
  if (status) {
    throw new GitSyncError("git_sync_dirty_workspace", "工作区存在未提交改动；请先提交、推送并核对远端 SHA。");
  }

  const branch = (await git(["symbolic-ref", "--short", "HEAD"])).trim();
  if (!branch) {
    throw new GitSyncError("git_sync_detached_head", "当前处于 detached HEAD，无法核对同名远端分支。");
  }

  const head = (await git(["rev-parse", "--verify", "HEAD"])).trim();
  await git([
    "fetch",
    "--quiet",
    remote,
    `+refs/heads/main:refs/remotes/${remote}/main`,
    `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`,
  ]);

  const main = (await git(["rev-parse", "--verify", `refs/remotes/${remote}/main`])).trim();
  const remoteHeads = await git([
    "ls-remote",
    "--heads",
    remote,
    "refs/heads/main",
    `refs/heads/${branch}`,
  ]);
  const remoteRefs = parseRemoteHeads(remoteHeads);
  const remoteBranch = remoteRefs.get(`refs/heads/${branch}`);
  if (!remoteBranch) {
    if (autoPushNewBranch) {
      await git(["push", "--set-upstream", remote, branch]);
      const pushedHeads = parseRemoteHeads(
        await git(["ls-remote", "--heads", remote, "refs/heads/main", `refs/heads/${branch}`]),
      );
      const pushedBranch = pushedHeads.get(`refs/heads/${branch}`);
      if (pushedBranch !== head) {
        throw new GitSyncError(
          "git_sync_remote_branch_resolution_failed",
          `首次推送后未能核验远端 ${remote}/${branch} 与本地 HEAD 一致。`,
        );
      }
      return { branch, head, main, remoteBranch: pushedBranch, pushed: true };
    }
    throw new GitSyncError("git_sync_remote_branch_missing", `远端分支 ${remote}/${branch} 尚不存在。`);
  }
  if (remoteBranch !== head) {
    throw new GitSyncError(
      "git_sync_remote_branch_mismatch",
      `本地 HEAD ${head} 与远端 ${remote}/${branch} ${remoteBranch} 不一致。`,
    );
  }

  const remoteMain = remoteRefs.get("refs/heads/main");
  if (!remoteMain || remoteMain !== main) {
    throw new GitSyncError("git_sync_stale_main", `本地 ${remote}/main 不是远端最新提交；请重新抓取后重试。`);
  }

  await assertAncestor(git, main, head);
  return { branch, head, main, remoteBranch };
}

export async function runGitSyncCli({
  verify = verifyGitSync,
  args = process.argv.slice(2),
  stdout = (message) => process.stdout.write(`${message}\n`),
  stderr = (message) => process.stderr.write(`${message}\n`),
} = {}) {
  try {
    const result = await verify({ autoPushNewBranch: args.includes("--push-new") });
    stdout(
      `git_sync_ok branch=${result.branch} head=${result.head} main=${result.main} remote=origin/${result.branch}`,
    );
    return 0;
  } catch (error) {
    const code = error instanceof GitSyncError ? error.code : "git_sync_failed";
    const message = error instanceof Error ? error.message : String(error);
    stderr(`${code}: ${message}`);
    return 1;
  }
}

function runGit(cwd) {
  return async (args) => {
    const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8" });
    return stdout;
  };
}

async function assertAncestor(git, ancestor, descendant) {
  try {
    await git(["merge-base", "--is-ancestor", ancestor, descendant]);
  } catch (error) {
    if (error?.code === 1 || error?.exitCode === 1) {
      throw new GitSyncError("git_sync_main_not_merged", `当前分支尚未包含最新 ${ancestor}。`);
    }
    throw error;
  }
}

function parseRemoteHeads(output) {
  return new Map(
    output
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [sha, ref] = line.trim().split(/\s+/);
        return [ref, sha];
      }),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runGitSyncCli();
}
