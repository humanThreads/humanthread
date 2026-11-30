import assert from "node:assert/strict";
import { test } from "node:test";

import { GitSyncError, runGitSyncCli, verifyGitSync } from "./verify-git-sync.mjs";

const HEAD = "1".repeat(40);
const MAIN = "2".repeat(40);
const BRANCH = "codex/open-source-platform";

function successfulGit(overrides = {}) {
  return async (args) => {
    const key = args.join(" ");
    if (key in overrides) return overrides[key];
    if (key === "status --porcelain=v1 --untracked-files=all") return "";
    if (key === "symbolic-ref --short HEAD") return `${BRANCH}\n`;
    if (key === "rev-parse --verify HEAD") return `${HEAD}\n`;
    if (key === `fetch --quiet origin +refs/heads/main:refs/remotes/origin/main +refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}`) return "";
    if (key === "rev-parse --verify refs/remotes/origin/main") return `${MAIN}\n`;
    if (key === `ls-remote --heads origin refs/heads/main refs/heads/${BRANCH}`) {
      return `${MAIN}\trefs/heads/main\n${HEAD}\trefs/heads/${BRANCH}\n`;
    }
    if (key === `merge-base --is-ancestor ${MAIN} ${HEAD}`) return "";
    throw new Error(`unexpected git command: ${key}`);
  };
}

test("远端同名分支与本地 HEAD 一致且包含最新 main 时通过", async () => {
  const result = await verifyGitSync({ git: successfulGit() });

  assert.deepEqual(result, { branch: BRANCH, head: HEAD, main: MAIN, remoteBranch: HEAD });
});

test("工作区存在未提交改动时拒绝继续", async () => {
  await assert.rejects(
    verifyGitSync({
      git: successfulGit({ "status --porcelain=v1 --untracked-files=all": " M package.json\n?? note.md\n" }),
    }),
    (error) => error instanceof GitSyncError && error.code === "git_sync_dirty_workspace",
  );
});

test("远端同名分支尚未创建或 SHA 不一致时拒绝", async () => {
  await assert.rejects(
    verifyGitSync({
      git: successfulGit({
        [`ls-remote --heads origin refs/heads/main refs/heads/${BRANCH}`]: `${MAIN}\trefs/heads/main\n`,
      }),
    }),
    (error) => error instanceof GitSyncError && error.code === "git_sync_remote_branch_missing",
  );

  await assert.rejects(
    verifyGitSync({
      git: successfulGit({
        [`ls-remote --heads origin refs/heads/main refs/heads/${BRANCH}`]: `${MAIN}\trefs/heads/main\n${"3".repeat(40)}\trefs/heads/${BRANCH}\n`,
      }),
    }),
    (error) => error instanceof GitSyncError && error.code === "git_sync_remote_branch_mismatch",
  );
});

test("最新 main 未包含在当前分支时拒绝继续", async () => {
  const git = successfulGit();

  await assert.rejects(
    verifyGitSync({
      git: async (args) => {
        if (args.join(" ") === `merge-base --is-ancestor ${MAIN} ${HEAD}`) {
          throw Object.assign(new Error("exit 1"), { exitCode: 1 });
        }
        return git(args);
      },
    }),
    (error) => error instanceof GitSyncError && error.code === "git_sync_main_not_merged",
  );
});

test("首次推送会创建同名远端分支并再次核验", async () => {
  const calls = [];
  let pushed = false;
  const git = async (args) => {
    calls.push(args);
    const key = args.join(" ");
    if (key === "status --porcelain=v1 --untracked-files=all") return "";
    if (key === "symbolic-ref --short HEAD") return `${BRANCH}\n`;
    if (key === "rev-parse --verify HEAD") return `${HEAD}\n`;
    if (key.startsWith("fetch --quiet origin")) return "";
    if (key === "rev-parse --verify refs/remotes/origin/main") return `${MAIN}\n`;
    if (key === `push --set-upstream origin ${BRANCH}`) {
      pushed = true;
      return "";
    }
    if (key === `ls-remote --heads origin refs/heads/main refs/heads/${BRANCH}`) {
      return pushed ? `${MAIN}\trefs/heads/main\n${HEAD}\trefs/heads/${BRANCH}\n` : `${MAIN}\trefs/heads/main\n`;
    }
    if (key === `merge-base --is-ancestor ${MAIN} ${HEAD}`) return "";
    throw new Error(`unexpected git command: ${key}`);
  };

  const result = await verifyGitSync({ autoPushNewBranch: true, git });

  assert.equal(calls.filter((args) => args[0] === "push").length, 1);
  assert.deepEqual(result, { branch: BRANCH, head: HEAD, main: MAIN, remoteBranch: HEAD, pushed: true });
});

test("未显式允许时缺失远端分支不会触发推送", async () => {
  await assert.rejects(
    verifyGitSync({
      git: successfulGit({
        [`ls-remote --heads origin refs/heads/main refs/heads/${BRANCH}`]: `${MAIN}\trefs/heads/main\n`,
      }),
    }),
    (error) => error instanceof GitSyncError && error.code === "git_sync_remote_branch_missing",
  );
});

test("正文与远端引用重名时仍以完整引用核对远端 SHA", async () => {
  const result = await verifyGitSync({
    git: successfulGit({
      [`ls-remote --heads origin refs/heads/main refs/heads/${BRANCH}`]: [
        `${MAIN}\trefs/heads/main`,
        `${MAIN}\trefs/heads/main`,
        `${HEAD}\trefs/heads/${BRANCH}`,
      ].join("\n"),
    }),
  });

  assert.equal(result.remoteBranch, HEAD);
});

test("命令行成功时输出已核验的提交信息", async () => {
  const stdout = [];

  const exitCode = await runGitSyncCli({
    verify: async () => ({ branch: BRANCH, head: HEAD, main: MAIN, remoteBranch: HEAD }),
    stdout: (message) => stdout.push(message),
    stderr: () => assert.fail("成功路径不应写 stderr"),
  });

  assert.equal(exitCode, 0);
  assert.deepEqual(stdout, [`git_sync_ok branch=${BRANCH} head=${HEAD} main=${MAIN} remote=origin/${BRANCH}`]);
});

test("命令行显式允许时只在首次推送后核验", async () => {
  const options = [];

  const exitCode = await runGitSyncCli({
    args: ["--push-new"],
    verify: async (input) => {
      options.push(input);
      return { branch: BRANCH, head: HEAD, main: MAIN, remoteBranch: HEAD, pushed: true };
    },
    stdout: () => {},
    stderr: () => assert.fail("成功路径不应写 stderr"),
  });

  assert.equal(exitCode, 0);
  assert.deepEqual(options, [{ autoPushNewBranch: true }]);
});

test("命令行同步失败时返回非零退出码和稳定错误码", async () => {
  const stderr = [];

  const exitCode = await runGitSyncCli({
    verify: async () => {
      throw new GitSyncError("git_sync_dirty_workspace", "工作区存在未提交改动");
    },
    stdout: () => assert.fail("失败路径不应写 stdout"),
    stderr: (message) => stderr.push(message),
  });

  assert.equal(exitCode, 1);
  assert.deepEqual(stderr, ["git_sync_dirty_workspace: 工作区存在未提交改动"]);
});
