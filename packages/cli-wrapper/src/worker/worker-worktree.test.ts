import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it, vi } from "vitest";

import { createWorkerWorktreeManager, syncWorkerGit } from "./worker-worktree";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await execFileAsync("git", [
    "-c", "user.name=HumanThread Test",
    "-c", "user.email=worker@example.com",
    ...args,
  ], { cwd });
  return result.stdout.trim();
}

function stableWorktreePath(url: string, branch: string): string {
  const taskKey = createHash("sha256").update(url).update("\u0000").update(branch).digest("hex");
  return `/state/worktrees/task-${taskKey}`;
}

function restrictiveGitEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...environment,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    HOME: "/nonexistent-humanthread-home",
  };
}

describe("Linux Worker worktree manager", () => {
  it("fast-forwards a stale task branch to the complete source instead of creating rule-only divergence", async () => {
    const root = await mkdtemp(join(tmpdir(), "ht-rule-fast-forward-"));
    try {
      const remote = join(root, "remote.git"); const seed = join(root, "seed"); const worktree = join(root, "worktree");
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "AGENTS.md"), "old rules\n");
      await git(seed, "add", "."); await git(seed, "commit", "-m", "base");
      await git(seed, "remote", "add", "origin", remote); await git(seed, "push", "origin", "main");
      await git(seed, "branch", "task/JT100033"); await git(seed, "push", "origin", "task/JT100033");
      await writeFile(join(seed, "AGENTS.md"), "new rules\n");
      await writeFile(join(seed, "tool.mjs"), "export const protocol = 2;\n");
      await git(seed, "add", "."); await git(seed, "commit", "-m", "complete protocol fix");
      await git(seed, "push", "origin", "main");
      await git(root, "clone", remote, worktree); await git(worktree, "checkout", "task/JT100033");
      await writeFile(join(worktree, "draft.txt"), "prior chapter draft\n");

      const result = await syncWorkerGit({ worktree, cache: remote, remoteUrl: remote, branch: "main", environment: { PATH: process.env.PATH } });

      expect(result.headCommit).toBe(result.sourceCommit);
      expect(await git(worktree, "branch", "--show-current")).toBe("task/JT100033");
      expect(await readFile(join(worktree, "tool.mjs"), "utf8")).toBe("export const protocol = 2;\n");
      expect(await readFile(join(worktree, "draft.txt"), "utf8")).toBe("prior chapter draft\n");
      expect(await git(worktree, "log", "--format=%s", "-1")).toBe("complete protocol fix");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("blocks a source fast-forward that would overwrite a draft without committing a partial rule update", async () => {
    const root = await mkdtemp(join(tmpdir(), "ht-rule-ff-conflict-"));
    try {
      const remote = join(root, "remote.git"); const seed = join(root, "seed"); const worktree = join(root, "worktree");
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "AGENTS.md"), "old rules\n");
      await git(seed, "add", "."); await git(seed, "commit", "-m", "base");
      await git(seed, "remote", "add", "origin", remote); await git(seed, "push", "origin", "main");
      await git(seed, "branch", "task/JT100033"); await git(seed, "push", "origin", "task/JT100033");
      await writeFile(join(seed, "AGENTS.md"), "new rules\n");
      await writeFile(join(seed, "draft.txt"), "upstream file\n");
      await git(seed, "add", "."); await git(seed, "commit", "-m", "update"); await git(seed, "push", "origin", "main");
      await git(root, "clone", remote, worktree); await git(worktree, "checkout", "task/JT100033");
      const before = await git(worktree, "rev-parse", "HEAD");
      await writeFile(join(worktree, "draft.txt"), "private draft\n");

      await expect(syncWorkerGit({ worktree, cache: remote, remoteUrl: remote, branch: "main", environment: { PATH: process.env.PATH } }))
        .rejects.toMatchObject({ code: "git_sync_conflict" });
      expect(await git(worktree, "rev-parse", "HEAD")).toBe(before);
      expect(await readFile(join(worktree, "draft.txt"), "utf8")).toBe("private draft\n");
      expect(await readFile(join(worktree, "AGENTS.md"), "utf8")).toBe("old rules\n");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("prepares the canonical task branch from the refreshed main branch before Worker Git sync reports success", async () => {
    const root = await mkdtemp(join(tmpdir(), "ht-task-branch-bootstrap-"));
    try {
      const remote = join(root, "remote.git");
      const seed = join(root, "seed");
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "AGENTS.md"), "platform rules v1\n");
      await git(seed, "add", ".");
      await git(seed, "commit", "-m", "base rules");
      await git(seed, "remote", "add", "origin", remote);
      await git(seed, "push", "origin", "main");
      await writeFile(join(seed, "new.txt"), "latest main\n");
      await git(seed, "add", "."); await git(seed, "commit", "-m", "latest main");
      await git(seed, "push", "origin", "main");

      const manager = createWorkerWorktreeManager({ stateDirectory: join(root, "state"), environment: { PATH: process.env.PATH } });
      const preparation = await manager.prepare({
        agentRunId: "run_1",
        repository: { url: `file://${remote}`, branch: "task/JT100033", branchPolicy: { allowedBranches: ["task/*"] } },
        workspaceKey: "loop_run_1",
        taskGit: { taskId: "task_1", shortId: "JT100033", baseBranch: "main" },
      });
      const sync = await preparation.syncGit?.({ branch: "main" });

      expect(sync).toMatchObject({ branch: "main", sourceCommit: expect.stringMatching(/^[a-f0-9]{40}$/u) });
      expect(await git(preparation.cwd, "branch", "--show-current")).toBe("task/JT100033");
      expect(await git(preparation.cwd, "rev-parse", "HEAD")).toBe(await git(preparation.cwd, "rev-parse", "origin/main"));
      expect(await git(preparation.cwd, "branch", "--show-current")).not.toBe("2026-JT100033");
      expect(await git(preparation.cwd, "rev-parse", "main")).toBe(await git(preparation.cwd, "rev-parse", "origin/main"));
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("reuses synchronized cached main even when it is checked out in another worktree", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ht-main-checked-")));
    try {
      const remote = join(root, "remote.git"); const seed = join(root, "seed");
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "README.md"), "source"); await git(seed, "add", "."); await git(seed, "commit", "-m", "base");
      await git(seed, "remote", "add", "origin", remote); await git(seed, "push", "origin", "main");
      const state = join(root, "state");
      const manager = createWorkerWorktreeManager({ stateDirectory: state, environment: { PATH: process.env.PATH } });
      const input = { repository: { url: `file://${remote}`, branch: "task/JT100033", branchPolicy: { allowedBranches: ["task/*"] } },
        workspaceKey: "run_1", taskGit: { taskId: "task_1", shortId: "JT100033", baseBranch: "main" as const } };
      const first = await manager.prepare({ ...input, agentRunId: "first" });
      const cache = join(state, "repositories", `${createHash("sha256").update(input.repository.url).digest("hex")}.git`);
      const mainTree = join(root, "main-tree"); await git(root, "--git-dir", cache, "worktree", "add", mainTree, "main");
      const second = await manager.prepare({ ...input, agentRunId: "second" });
      expect(second.cwd).toBe(first.cwd);
      expect(await git(mainTree, "branch", "--show-current")).toBe("main");
      await writeFile(join(seed, "next.txt"), "next"); await git(seed, "add", "."); await git(seed, "commit", "-m", "update"); await git(seed, "push", "origin", "main");
      await expect(manager.prepare({ ...input, agentRunId: "third" })).rejects.toMatchObject({ code: "task_git_main_checked_out" });
      expect(await git(mainTree, "rev-parse", "HEAD")).toBe(await git(first.cwd, "rev-parse", "main"));
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("reuses the same task workspace across stages before the task branch exists remotely", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ht-task-stage-reuse-")));
    try {
      const remote = join(root, "remote.git");
      const seed = join(root, "seed");
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "README.md"), "main source\n");
      await git(seed, "add", ".");
      await git(seed, "commit", "-m", "base");
      await git(seed, "remote", "add", "origin", remote);
      await git(seed, "push", "origin", "main");
      const manager = createWorkerWorktreeManager({ stateDirectory: join(root, "state"), environment: { PATH: process.env.PATH } });
      const input = {
        repository: { url: `file://${remote}`, branch: "task/JT100033", branchPolicy: { allowedBranches: ["task/*"] } },
        workspaceKey: "loop_run_1",
        taskGit: { taskId: "task_1", shortId: "JT100033", baseBranch: "main" },
      };
      const stageOne = await manager.prepare({ agentRunId: "stage_1", ...input });
      await writeFile(join(stageOne.cwd, "committed.md"), "committed stage output\n");
      await git(stageOne.cwd, "add", "."); await git(stageOne.cwd, "commit", "-m", "stage output");
      await writeFile(join(stageOne.cwd, "planning.md"), "stage one output\n");
      await writeFile(join(seed, "next-main.md"), "parallel update\n");
      await git(seed, "add", "."); await git(seed, "commit", "-m", "parallel main update");
      await git(seed, "push", "origin", "main");

      const stageTwo = await manager.prepare({ agentRunId: "stage_2", ...input });

      expect(stageTwo.cwd).toBe(stageOne.cwd);
      expect(await readFile(join(stageTwo.cwd, "planning.md"), "utf8")).toBe("stage one output\n");
      expect(await git(stageTwo.cwd, "branch", "--show-current")).toBe("task/JT100033");
      expect(await readFile(join(stageTwo.cwd, "committed.md"), "utf8")).toBe("committed stage output\n");
      expect(await git(stageTwo.cwd, "rev-parse", "main")).toBe(await git(seed, "rev-parse", "main"));
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each(["missing", "behind"])("resumes remote task commits with %s local branch", async (localState) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ht-task-stage-pushed-")));
    try {
      const remote = join(root, "remote.git");
      const seed = join(root, "seed");
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "README.md"), "main source\n");
      await git(seed, "add", "."); await git(seed, "commit", "-m", "base");
      await git(seed, "remote", "add", "origin", remote); await git(seed, "push", "origin", "main");
      await git(seed, "checkout", "-b", "task/JT100033");
      await writeFile(join(seed, "remote-chapter.md"), "remote task progress");
      await git(seed, "add", "."); await git(seed, "commit", "-m", "remote progress");
      await git(seed, "push", "origin", "task/JT100033");
      const manager = createWorkerWorktreeManager({ stateDirectory: join(root, "state"), environment: { PATH: process.env.PATH } });
      const input = {
        repository: { url: `file://${remote}`, branch: "task/JT100033", branchPolicy: { allowedBranches: ["task/*"] } },
        workspaceKey: "loop_run_1",
        taskGit: { taskId: "task_1", shortId: "JT100033", baseBranch: "main" },
      };
      // Simulate an existing cache without a local task branch.
      const warmup = await manager.prepare({ agentRunId: "warmup", repository: { ...input.repository, branch: "main", branchPolicy: { allowedBranches: ["main"] } } });
      if (localState === "missing") await git(warmup.cwd, "branch", "-D", "task/JT100033");
      else await git(warmup.cwd, "branch", "-f", "task/JT100033", "main");
      const stageOne = await manager.prepare({ agentRunId: "stage_1", ...input });
      await writeFile(join(stageOne.cwd, "planning.md"), "stage one output\n");

      const stageTwo = await manager.prepare({ agentRunId: "stage_2", ...input });

      expect(stageTwo.cwd).toBe(stageOne.cwd);
      expect(await readFile(join(stageTwo.cwd, "planning.md"), "utf8")).toBe("stage one output\n");
      expect(await readFile(join(stageTwo.cwd, "remote-chapter.md"), "utf8")).toBe("remote task progress");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("preserves a prior Run branch instead of resetting its local commits", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ht-task-branch-resume-")));
    try {
      const remote = join(root, "remote.git"); const seed = join(root, "seed");
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "README.md"), "base");
      await git(seed, "add", "."); await git(seed, "commit", "-m", "base");
      await git(seed, "remote", "add", "origin", remote); await git(seed, "push", "origin", "main");
      const manager = createWorkerWorktreeManager({ stateDirectory: join(root, "state"), environment: { PATH: process.env.PATH } });
      const input = { repository: { url: `file://${remote}`, branch: "task/JT100033", branchPolicy: { allowedBranches: ["task/*"] } }, taskGit: { taskId: "task_1", shortId: "JT100033", baseBranch: "main" } };
      const first = await manager.prepare({ agentRunId: "first", workspaceKey: "run_a", ...input });
      await writeFile(join(first.cwd, "chapter.md"), "unpublished chapter");
      await git(first.cwd, "add", "."); await git(first.cwd, "commit", "-m", "chapter");
      const commit = await git(first.cwd, "rev-parse", "HEAD");
      // A new Run may use the same task branch only after the previous checkout
      // is released; the local branch itself remains authoritative progress.
      await git(first.cwd, "checkout", "--detach");
      const next = await manager.prepare({ agentRunId: "next", workspaceKey: "run_b", ...input });
      expect(await git(next.cwd, "rev-parse", "HEAD")).toBe(commit);
      expect(await readFile(join(next.cwd, "chapter.md"), "utf8")).toBe("unpublished chapter");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("starts a new Run without an occupied task branch or leaked prior drafts", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ht-task-run-restart-")));
    try {
      const remote = join(root, "remote.git"); const seed = join(root, "seed");
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "README.md"), "base");
      await git(seed, "add", "."); await git(seed, "commit", "-m", "base");
      await git(seed, "remote", "add", "origin", remote); await git(seed, "push", "origin", "main");
      const manager = createWorkerWorktreeManager({ stateDirectory: join(root, "state"), environment: { PATH: process.env.PATH } });
      const input = { repository: { url: `file://${remote}`, branch: "task/JT100033", branchPolicy: { allowedBranches: ["task/*"] } }, taskGit: { taskId: "task_1", shortId: "JT100033", baseBranch: "main" } };
      const first = await manager.prepare({ agentRunId: "first", workspaceKey: "run_a", ...input });
      await writeFile(join(first.cwd, "chapter.md"), "committed progress");
      await git(first.cwd, "add", "."); await git(first.cwd, "commit", "-m", "chapter");
      await writeFile(join(first.cwd, "draft.md"), "private prior run");
      const next = await manager.prepare({ agentRunId: "next", workspaceKey: "run_b", ...input });
      expect(await git(next.cwd, "branch", "--show-current")).toBe("task/JT100033");
      expect(await readFile(join(next.cwd, "chapter.md"), "utf8")).toBe("committed progress");
      await expect(readFile(join(next.cwd, "draft.md"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each(["ahead", "behind", "diverged"])("新Run在不同卷owner下正确处理本地任务分支%s关系", async (relation) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ht-task-new-owner-")));
    try {
      const remote = join(root, "remote.git"); const seed = join(root, "seed");
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "README.md"), "base");
      await git(seed, "add", "."); await git(seed, "commit", "-m", "base");
      await git(seed, "remote", "add", "origin", remote); await git(seed, "push", "origin", "main");
      const stateDirectory = join(root, "state");
      const input = { repository: { url: `file://${remote}`, branch: "task/JT100033", branchPolicy: { allowedBranches: ["task/*"] } }, taskGit: { taskId: "task_1", shortId: "JT100033", baseBranch: "main" } };
      const first = await createWorkerWorktreeManager({ stateDirectory, environment: { PATH: process.env.PATH } }).prepare({ agentRunId: "first", workspaceKey: "run_a", ...input });
      await git(first.cwd, "push", "origin", "HEAD:task/JT100033");
      if (relation !== "behind") {
        await writeFile(join(first.cwd, "chapter.md"), "local planning checkpoint");
        await git(first.cwd, "add", "."); await git(first.cwd, "commit", "-m", "local planning");
      }
      const previousHead = await git(first.cwd, "rev-parse", "HEAD");
      if (relation !== "ahead") {
        await git(seed, "checkout", "-b", "task/JT100033");
        await writeFile(join(seed, "remote-chapter.md"), "remote planning checkpoint");
        await git(seed, "add", "."); await git(seed, "commit", "-m", "remote planning");
        await git(seed, "push", "origin", "task/JT100033");
      }
      await writeFile(join(first.cwd, "draft.md"), "keep prior run draft");
      const manager = createWorkerWorktreeManager({
        stateDirectory, environment: { PATH: process.env.PATH, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" },
        runGit: async (args, options) => { await execFileAsync("git", args, { env: { ...options?.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" } }); },
      });
      const preparation = manager.prepare({ agentRunId: "next", workspaceKey: "run_b", ...input });
      if (relation === "diverged") {
        await expect(preparation).rejects.toMatchObject({ code: "task_git_branch_diverged" });
        expect(await git(first.cwd, "rev-parse", "task/JT100033")).toBe(previousHead);
      } else {
        const next = await preparation;
        expect(await git(next.cwd, "branch", "--show-current")).toBe("task/JT100033");
        expect(await git(next.cwd, "rev-parse", "HEAD")).toBe(relation === "ahead" ? previousHead : await git(seed, "rev-parse", "HEAD"));
        expect(await readFile(join(next.cwd, relation === "ahead" ? "chapter.md" : "remote-chapter.md"), "utf8")).toContain("checkpoint");
        await expect(readFile(join(next.cwd, "draft.md"))).rejects.toMatchObject({ code: "ENOENT" });
        await writeFile(join(next.cwd, "next-stage-draft.md"), "uncommitted stage output");
        const laterStage = await manager.prepare({ agentRunId: "later_stage", workspaceKey: "run_b", ...input });
        expect(laterStage.cwd).toBe(next.cwd);
        expect(await readFile(join(laterStage.cwd, "next-stage-draft.md"), "utf8")).toBe("uncommitted stage output");
        expect(await git(laterStage.cwd, "branch", "--show-current")).toBe("task/JT100033");
      }
      expect(await readFile(join(first.cwd, "draft.md"), "utf8")).toBe("keep prior run draft");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("resumes a task after its dirty checkout is preserved with a different volume owner", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ht-task-preserved-owner-")));
    try {
      const remote = join(root, "remote.git"); const seed = join(root, "seed");
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "README.md"), "base");
      await git(seed, "add", "."); await git(seed, "commit", "-m", "base");
      await git(seed, "remote", "add", "origin", remote); await git(seed, "push", "origin", "main");
      const manager = createWorkerWorktreeManager({
        stateDirectory: join(root, "state"), environment: { PATH: process.env.PATH },
        runGit: async (args, options) => {
          // Exercise Git's real ownership check without requiring chown/root.
          const differentOwner = args.includes("--detach") ? { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" } : {};
          await execFileAsync("git", args, { env: { ...options?.env, ...differentOwner } });
        },
      });
      const input = { repository: { url: `file://${remote}`, branch: "task/JT100033", branchPolicy: { allowedBranches: ["task/*"] } }, taskGit: { taskId: "task_1", shortId: "JT100033", baseBranch: "main" } };
      const first = await manager.prepare({ agentRunId: "first", workspaceKey: "run_a", ...input });
      await writeFile(join(first.cwd, "draft.md"), "preserve this draft");
      // Missing reuse metadata triggers the production quarantine path.
      await rm(`${first.cwd}.metadata.json`);
      const next = await manager.prepare({ agentRunId: "retry", workspaceKey: "run_a", ...input });
      expect(await git(next.cwd, "branch", "--show-current")).toBe("task/JT100033");
      const entries = (await git(next.cwd, "worktree", "list", "--porcelain")).split("\n\n");
      const preserved = entries.flatMap(entry => entry.split("\n")).find(line => line.startsWith(`worktree ${first.cwd}-preserved-`))?.slice(9);
      expect(preserved).toBeDefined();
      expect(await readFile(join(preserved!, "draft.md"), "utf8")).toBe("preserve this draft");
      await expect(readFile(join(next.cwd, "draft.md"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("quarantines dirty files when a retained checkout lost its bare-cache registration", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ht-task-orphan-checkout-")));
    try {
      const remote = join(root, "remote.git"); const seed = join(root, "seed");
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "README.md"), "base");
      await git(seed, "add", "."); await git(seed, "commit", "-m", "base");
      await git(seed, "remote", "add", "origin", remote); await git(seed, "push", "origin", "main");
      const manager = createWorkerWorktreeManager({ stateDirectory: join(root, "state"), runtime: "kubernetes", environment: { PATH: process.env.PATH } });
      const input = {
        repository: { url: `file://${remote}`, branch: "task/JT100033", branchPolicy: { allowedBranches: ["task/*"] } },
        workspaceKey: "loop_run_1",
        taskGit: { taskId: "task_1", shortId: "JT100033", baseBranch: "main" },
      };
      const first = await manager.prepare({ agentRunId: "first", ...input });
      await writeFile(join(first.cwd, "planning.md"), "keep this planning output");
      await first.cleanup?.();
      await rm(`${first.cwd}.metadata.json`);
      const registrationDirectory = await git(first.cwd, "rev-parse", "--absolute-git-dir");
      const cache = registrationDirectory.split("/worktrees/")[0]!;
      const standalone = join(root, "standalone");
      await git(root, "clone", "--no-hardlinks", "--branch", input.repository.branch, cache, standalone);
      await rm(join(first.cwd, ".git"));
      await rename(join(standalone, ".git"), join(first.cwd, ".git"));
      await rm(registrationDirectory, { recursive: true, force: true });
      expect(await git(root, "--git-dir", cache, "worktree", "list", "--porcelain")).not.toContain(first.cwd);

      const retry = await manager.prepare({ agentRunId: "retry", ...input });

      expect(retry.cwd).toBe(first.cwd);
      expect(await git(retry.cwd, "branch", "--show-current")).toBe("task/JT100033");
      const directories = await readdir(join(root, "state", "tasks"));
      const preservedName = directories.find((name) => name.startsWith(`${first.cwd.split("/").at(-1)}-preserved-`));
      expect(preservedName).toBeDefined();
      expect(await readFile(join(root, "state", "tasks", preservedName!, "planning.md"), "utf8")).toBe("keep this planning output");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("rejects task branch preparation when authoritative shortId is missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "ht-task-branch-no-short-id-"));
    try {
      const remote = join(root, "remote.git");
      const seed = join(root, "seed");
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "README.md"), "base\n");
      await git(seed, "add", "."); await git(seed, "commit", "-m", "base");
      await git(seed, "remote", "add", "origin", remote); await git(seed, "push", "origin", "main");
      const manager = createWorkerWorktreeManager({ stateDirectory: join(root, "state"), environment: { PATH: process.env.PATH } });

      await expect(manager.prepare({
        agentRunId: "run_1",
        repository: { url: `file://${remote}`, branch: "task/undefined", branchPolicy: { allowedBranches: ["task/*"] } },
        taskGit: { taskId: "task_1", shortId: "", baseBranch: "main" },
      })).rejects.toMatchObject({ code: "task_git_identity_invalid" });
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each(["missing", "same_run", "new_run"])("isolates cached output with %s ownership after a remote push", async (ownership) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ht-cache-owner-")));
    try {
      const remote = join(root, "remote.git");
      const seed = join(root, "seed");
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "code.txt"), "current source\n");
      await git(seed, "add", ".");
      await git(seed, "commit", "-m", "base");
      await git(seed, "remote", "add", "origin", remote);
      await git(seed, "push", "origin", "main");
      const manager = createWorkerWorktreeManager({ stateDirectory: join(root, "state"), environment: { PATH: process.env.PATH } });
      const repository = { url: `file://${remote}`, branch: "main", branchPolicy: { allowedBranches: ["main"] } };
      const first = await manager.prepare({ agentRunId: "first", repository, ...(ownership === "missing" ? {} : { workspaceKey: "run_a" }) });
      await writeFile(join(first.cwd, "committed.txt"), "earlier stage\n");
      await git(first.cwd, "add", ".");
      await git(first.cwd, "commit", "-m", "earlier stage");
      if (ownership === "missing") await git(first.cwd, "reset", "--hard", "HEAD~1");
      if (ownership === "same_run") await git(first.cwd, "push", "origin", "HEAD:main");
      await writeFile(join(first.cwd, "draft.txt"), "private prior output\n");
      const next = await manager.prepare({ agentRunId: "next", repository, workspaceKey: ownership === "same_run" ? "run_a" : "run_b" });
      expect(await readFile(join(next.cwd, "code.txt"), "utf8")).toBe("current source\n");
      if (ownership === "same_run") {
        expect(await readFile(join(next.cwd, "draft.txt"), "utf8")).toBe("private prior output\n");
      } else {
        await expect(readFile(join(next.cwd, "draft.txt"))).rejects.toMatchObject({ code: "ENOENT" });
        await expect(readFile(join(next.cwd, "committed.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it.each([".humanthread/loops/task/subloops/work/prompts/main.md", ".agents/skills/review/SKILL.md", "apps/web/AGENTS.md", ".agents/skills/中文技能/SKILL.md", ".agents/skills/review/中文参考.md", "apps/中文模块/AGENTS.md", ".agents/skills/review/line\nbreak.md", ".agents/skills/review/tab\tname.md"])("refreshes repository execution resources at %s", async (rulePath) => {
    const root = await mkdtemp(join(tmpdir(), "ht-rules-refresh-"));
    try {
      const remote = join(root, "remote.git");
      const seed = join(root, "seed");
      const worktree = join(root, "worktree");
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "AGENTS.md"), "global rules\n");
      await mkdir(join(seed, rulePath, ".."), { recursive: true });
      await writeFile(join(seed, rulePath), "old instructions\n");
      await git(seed, "add", ".");
      await git(seed, "commit", "-m", "base");
      await git(seed, "remote", "add", "origin", remote);
      await git(seed, "push", "origin", "main");
      await git(seed, "branch", "task");
      await git(seed, "push", "origin", "task");
      await writeFile(join(seed, rulePath), "current instructions\n");
      await git(seed, "commit", "-am", "refresh instructions");
      await git(seed, "push", "origin", "main");
      await git(root, "clone", remote, worktree);
      await git(worktree, "checkout", "task");
      await syncWorkerGit({ worktree, cache: remote, remoteUrl: remote, branch: "main", environment: { PATH: process.env.PATH } });
      expect(await readFile(join(worktree, rulePath), "utf8")).toBe("current instructions\n");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("preserves binary resources and executable modes while refreshing rules", async () => {
    const root = await mkdtemp(join(tmpdir(), "ht-rule-binary-"));
    try {
      const remote = join(root, "remote.git");
      const seed = join(root, "seed");
      const worktree = join(root, "worktree");
      const resource = ".humanthread/loops/task/resources/data.bin";
      const executable = ".agents/skills/run/check.sh";
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "AGENTS.md"), "rules\n");
      await git(seed, "add", ".");
      await git(seed, "commit", "-m", "base");
      await git(seed, "remote", "add", "origin", remote);
      await git(seed, "push", "origin", "main");
      await git(seed, "branch", "task");
      await git(seed, "push", "origin", "task");
      await mkdir(join(seed, resource, ".."), { recursive: true });
      await mkdir(join(seed, executable, ".."), { recursive: true });
      const bytes = Buffer.from([0, 255, 254, 128, 10]);
      await writeFile(join(seed, resource), bytes);
      await writeFile(join(seed, executable), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      await git(seed, "add", ".");
      await git(seed, "commit", "-m", "resources");
      await git(seed, "push", "origin", "main");
      await git(root, "clone", remote, worktree);
      await git(worktree, "checkout", "task");
      await syncWorkerGit({ worktree, cache: remote, remoteUrl: remote, branch: "main", environment: { PATH: process.env.PATH } });
      expect(await readFile(join(worktree, resource))).toEqual(bytes);
      expect(await git(worktree, "ls-files", "--stage", executable)).toMatch(/^100755 /u);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("does not include unrelated staged task output in the rule synchronization commit", async () => {
    const root = await mkdtemp(join(tmpdir(), "ht-rule-staging-"));
    try {
      const remote = join(root, "remote.git"); const seed = join(root, "seed"); const worktree = join(root, "worktree");
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "AGENTS.md"), "old\n");
      await git(seed, "add", "."); await git(seed, "commit", "-m", "base");
      await git(seed, "remote", "add", "origin", remote); await git(seed, "push", "origin", "main");
      await git(seed, "branch", "task"); await git(seed, "push", "origin", "task");
      await writeFile(join(seed, "AGENTS.md"), "current\n"); await git(seed, "commit", "-am", "rules"); await git(seed, "push", "origin", "main");
      await git(root, "clone", remote, worktree); await git(worktree, "checkout", "task");
      await writeFile(join(worktree, "pending.txt"), "unfinished task\n"); await git(worktree, "add", "pending.txt");
      await syncWorkerGit({ worktree, cache: remote, remoteUrl: remote, branch: "main", environment: { PATH: process.env.PATH } });
      expect(await git(worktree, "diff", "--cached", "--name-only")).toBe("pending.txt");
      expect(await git(worktree, "show", "--format=", "--name-only", "HEAD")).toBe("AGENTS.md");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("rolls back changed and new rules when the sync commit fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "ht-rule-rollback-"));
    try {
      const remote = join(root, "remote.git"); const seed = join(root, "seed"); const worktree = join(root, "worktree");
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "AGENTS.md"), "old\n");
      await git(seed, "add", "."); await git(seed, "commit", "-m", "base");
      await git(seed, "remote", "add", "origin", remote); await git(seed, "push", "origin", "main");
      await git(seed, "branch", "task"); await git(seed, "push", "origin", "task");
      await git(seed, "checkout", "task");
      await writeFile(join(seed, "task.txt"), "task work\n");
      await git(seed, "add", "."); await git(seed, "commit", "-m", "task work"); await git(seed, "push", "origin", "task");
      await git(seed, "checkout", "main");
      await writeFile(join(seed, "AGENTS.md"), "current\n");
      await mkdir(join(seed, ".agents/skills/new"), { recursive: true });
      await writeFile(join(seed, ".agents/skills/new/SKILL.md"), "new skill\n");
      await git(seed, "add", "."); await git(seed, "commit", "-m", "rules"); await git(seed, "push", "origin", "main");
      await git(root, "clone", remote, worktree); await git(worktree, "checkout", "task");
      await writeFile(join(worktree, "pending.txt"), "unfinished\n"); await git(worktree, "add", "pending.txt");
      await expect(syncWorkerGit({ worktree, cache: remote, remoteUrl: remote, branch: "main", environment: { PATH: process.env.PATH }, executeGit: async (args, env) => {
        if (args.includes("commit")) throw new Error("injected commit failure");
        await execFileAsync("git", args, { env });
      } })).rejects.toMatchObject({ code: "git_sync_conflict" });
      expect(await readFile(join(worktree, "AGENTS.md"), "utf8")).toBe("old\n");
      await expect(readFile(join(worktree, ".agents/skills/new/SKILL.md"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await git(worktree, "diff", "--cached", "--name-only")).toBe("pending.txt");
      expect(await git(worktree, "status", "--porcelain", "--", "AGENTS.md", ".agents")).toBe("");
      await syncWorkerGit({ worktree, cache: remote, remoteUrl: remote, branch: "main", environment: { PATH: process.env.PATH } });
      expect(await readFile(join(worktree, "AGENTS.md"), "utf8")).toBe("current\n");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("gives concurrent Runs on the same branch separate worktree paths", async () => {
    const manager = createWorkerWorktreeManager({ stateDirectory: "/state", exists: async () => false, mkdir: async () => undefined, runGit: async () => undefined, captureGit: async () => "" });
    const repository = { url: "https://git.example.com/acme/project.git", branch: "main", branchPolicy: { allowedBranches: ["main"] } };
    const first = await manager.prepare({ agentRunId: "first", repository, workspaceKey: "run_a" });
    const second = await manager.prepare({ agentRunId: "second", repository, workspaceKey: "run_b" });
    const retry = await manager.prepare({ agentRunId: "retry", repository, workspaceKey: "run_a" });
    expect(second.cwd).not.toBe(first.cwd);
    expect(retry.cwd).toBe(first.cwd);
  });

  it("applies the current source branch rules to an existing task worktree", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-git-sync-"));
    try {
      const remote = join(root, "remote.git");
      const seed = join(root, "seed");
      const worktree = join(root, "worktree");
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "AGENTS.md"), "rule v1\n");
      await git(seed, "add", "AGENTS.md");
      await git(seed, "commit", "-m", "rules v1");
      await git(seed, "remote", "add", "origin", remote);
      await git(seed, "push", "origin", "main");
      await git(seed, "checkout", "-b", "task/JT100033");
      await git(seed, "push", "origin", "task/JT100033");
      await git(seed, "checkout", "main");
      await writeFile(join(seed, "AGENTS.md"), "rule v2\n");
      await writeFile(join(seed, "CLAUDE.md"), "claude rule v2\n");
      await git(seed, "add", "AGENTS.md", "CLAUDE.md");
      await git(seed, "commit", "-m", "rules v2");
      await git(seed, "push", "origin", "main");
      await git(root, "clone", remote, worktree);
      await git(worktree, "checkout", "task/JT100033");

      const result = await syncWorkerGit({
        worktree,
        cache: remote,
        remoteUrl: remote,
        branch: "main",
        environment: {},
      });

      expect(await readFile(join(worktree, "AGENTS.md"), "utf8")).toBe("rule v2\n");
      expect(result.sourceCommit).toMatch(/^[a-f0-9]{40,64}$/u);
      expect(result.headCommit).toBe(await git(worktree, "rev-parse", "HEAD"));
      expect(await git(worktree, "status", "--porcelain")).toBe("");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("applies only the source branch rule changes when the task branch lacks unrelated source commits", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-git-sync-focused-"));
    try {
      const remote = join(root, "remote.git");
      const seed = join(root, "seed");
      const worktree = join(root, "worktree");
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "AGENTS.md"), "rule v1\n");
      await writeFile(join(seed, "shared.ts"), "export const version = 1;\n");
      await git(seed, "add", "AGENTS.md", "shared.ts");
      await git(seed, "commit", "-m", "base");
      await git(seed, "remote", "add", "origin", remote);
      await git(seed, "push", "origin", "main");
      await git(seed, "checkout", "-b", "task/JT100033");
      await writeFile(join(seed, "task.ts"), "export const task = true;\n");
      await git(seed, "add", "task.ts");
      await git(seed, "commit", "-m", "task work");
      await git(seed, "push", "origin", "task/JT100033");
      await git(seed, "checkout", "main");
      await writeFile(join(seed, "AGENTS.md"), "rule v2\n");
      await git(seed, "commit", "-am", "rules v2");
      await writeFile(join(seed, "unrelated.ts"), "export const unrelated = true;\n");
      await git(seed, "add", "unrelated.ts");
      await git(seed, "commit", "-m", "unrelated source work");
      await git(seed, "push", "origin", "main");
      await git(root, "clone", remote, worktree);
      await git(worktree, "checkout", "task/JT100033");

      await syncWorkerGit({
        worktree,
        cache: remote,
        remoteUrl: remote,
        branch: "main",
        environment: {},
      });

      expect(await readFile(join(worktree, "AGENTS.md"), "utf8")).toBe("rule v2\n");
      await expect(readFile(join(worktree, "unrelated.ts"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(join(worktree, "task.ts"), "utf8")).toBe("export const task = true;\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails closed and preserves the task checkout when a platform rule is modified locally", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-git-sync-conflict-"));
    try {
      const remote = join(root, "remote.git");
      const seed = join(root, "seed");
      const worktree = join(root, "worktree");
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "AGENTS.md"), "base\n");
      await git(seed, "add", "AGENTS.md");
      await git(seed, "commit", "-m", "base");
      await git(seed, "remote", "add", "origin", remote);
      await git(seed, "push", "origin", "main");
      await git(seed, "checkout", "-b", "task/JT100033");
      await writeFile(join(seed, "AGENTS.md"), "task rule\n");
      await git(seed, "commit", "-am", "task rule");
      await git(seed, "push", "origin", "task/JT100033");
      await git(seed, "checkout", "main");
      await writeFile(join(seed, "AGENTS.md"), "platform rule\n");
      await git(seed, "commit", "-am", "platform rule");
      await git(seed, "push", "origin", "main");
      await git(root, "clone", remote, worktree);
      await git(worktree, "checkout", "task/JT100033");
      await writeFile(join(worktree, "AGENTS.md"), "uncommitted task rule\n");

      await expect(syncWorkerGit({
        worktree,
        cache: remote,
        remoteUrl: remote,
        branch: "main",
        environment: {},
      })).rejects.toMatchObject({ code: "git_sync_conflict" });

      expect(await readFile(join(worktree, "AGENTS.md"), "utf8")).toBe("uncommitted task rule\n");
      expect(await git(worktree, "status", "--porcelain")).toBe("M AGENTS.md");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves the exact source bytes of synchronized platform rules", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-git-sync-bytes-"));
    try {
      const remote = join(root, "remote.git");
      const seed = join(root, "seed");
      const worktree = join(root, "worktree");
      const sourceRule = "\nrule v2\n\n";
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "AGENTS.md"), "rule v1\n");
      await git(seed, "add", "AGENTS.md");
      await git(seed, "commit", "-m", "rules v1");
      await git(seed, "remote", "add", "origin", remote);
      await git(seed, "push", "origin", "main");
      await git(seed, "checkout", "-b", "task/JT100033");
      await git(seed, "push", "origin", "task/JT100033");
      await git(seed, "checkout", "main");
      await writeFile(join(seed, "AGENTS.md"), sourceRule);
      await git(seed, "commit", "-am", "rules v2");
      await git(seed, "push", "origin", "main");
      await git(root, "clone", remote, worktree);
      await git(worktree, "checkout", "task/JT100033");

      await syncWorkerGit({
        worktree,
        cache: remote,
        remoteUrl: remote,
        branch: "main",
        environment: {},
      });

      expect(await readFile(join(worktree, "AGENTS.md"), "utf8")).toBe(sourceRule);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("verifies synchronized rules by blob identity rather than path alone", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-git-sync-blob-identity-"));
    const worktree = join(root, "worktree");
    try {
      const sourceCommit = "a".repeat(40);
      const taskCommit = "b".repeat(40);
      const executeGit = vi.fn().mockResolvedValue(undefined);
      const captureGit = vi.fn(async (args: string[]) => {
        if (args.includes("rev-parse") && args.includes("refs/remotes/origin/main")) return sourceCommit;
        if (args.includes("rev-parse") && args.includes("HEAD")) return taskCommit;
        if (args.includes("status")) return "";
        if (args.includes("ls-tree") && args.includes("--name-only")) return "AGENTS.md";
        if (args.includes("ls-tree") && args.includes(sourceCommit)) return `100644 blob ${"1".repeat(40)}\tAGENTS.md`;
        if (args.includes("ls-tree") && args.includes("HEAD")) return `100644 blob ${"2".repeat(40)}\tAGENTS.md`;
        if (args.includes("show")) return "rule";
        if (args.includes("diff") && args.includes("--cached")) return "AGENTS.md";
        return "";
      });

      await expect(syncWorkerGit({
        worktree,
        cache: "/state/repositories/project.git",
        branch: "main",
        environment: {},
        executeGit,
        captureGit,
        readGitFile: vi.fn().mockResolvedValue("rule"),
      })).rejects.toMatchObject({ code: "git_sync_not_applied" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("retries transient transport failures while synchronizing rules", async () => {
    const sourceCommit = "a".repeat(40);
    let fetchAttempts = 0;
    const executeGit = vi.fn(async (args: string[]) => {
      if (!args.includes("fetch")) return;
      fetchAttempts += 1;
      if (fetchAttempts === 1) {
        throw new Error("fatal: unable to access repository: GnuTLS recv error (-110)");
      }
    });
    const captureGit = vi.fn(async (args: string[]) => {
      if (args.includes("refs/remotes/origin/main")) return sourceCommit;
      return sourceCommit;
    });

    await syncWorkerGit({
      worktree: "/state/worktrees/task",
      cache: "/state/repositories/project.git",
      branch: "main",
      environment: {},
      executeGit,
      captureGit,
      sleep: vi.fn().mockResolvedValue(undefined),
    });

    expect(fetchAttempts).toBe(2);
  });

  it("reports distinguishable git.fetch and worktree.prepare boundaries", async () => {
    const phases: Array<{ phase: string; status: string; action?: string; code?: string | null }> = [];
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockResolvedValue(false),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit: vi.fn().mockResolvedValue(undefined),
    });

    await manager.prepare({
      agentRunId: "agent_run_1",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "2026-HUMANTHR1100008",
        branchPolicy: { allowedBranches: ["*HUMANTHR*"] },
      },
      reportPhase: (event) => { phases.push(event); },
    });

    expect(phases).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: "git.fetch", status: "running" }),
      expect.objectContaining({ phase: "git.fetch", status: "succeeded" }),
      expect.objectContaining({ phase: "worktree.prepare", status: "running", action: "create" }),
      expect.objectContaining({ phase: "worktree.prepare", status: "succeeded", action: "create" }),
      expect.objectContaining({ phase: "checkout.verify", status: "succeeded" }),
    ]));
  });

  it("reports a failed git.fetch boundary before rethrowing an unrelated fetch failure", async () => {
    const phases: Array<{ phase: string; status: string; code?: string | null }> = [];
    const runGit = vi.fn().mockImplementation(async (arguments_: string[]) => {
      if (arguments_.includes("fetch")) throw Object.assign(new Error("network down"), { code: "git_fetch_failed" });
    });
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockImplementation(async (path: string) => path.includes("repositories")),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
      captureGit: vi.fn().mockResolvedValue(""),
      readPrivateFile: vi.fn().mockResolvedValue(""),
      removePath: vi.fn().mockResolvedValue(undefined),
    });

    await expect(manager.prepare({
      agentRunId: "agent_run_1",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "2026-HUMANTHR1100008",
        branchPolicy: { allowedBranches: ["*HUMANTHR*"] },
      },
      reportPhase: (event) => { phases.push(event); },
    })).rejects.toMatchObject({ code: "git_fetch_failed" });

    expect(phases).toContainEqual(expect.objectContaining({ phase: "git.fetch", status: "failed" }));
  });

  it("retries a transient TLS reset during git fetch instead of failing the attempt", async () => {
    const phases: Array<{ phase: string; status: string; code?: string | null }> = [];
    let fetchAttempts = 0;
    const runGit = vi.fn().mockImplementation(async (arguments_: string[]) => {
      if (!arguments_.includes("fetch")) return;
      fetchAttempts += 1;
      if (fetchAttempts === 1) {
        // Exactly what the production Worker saw from GitHub: an intermittent
        // TLS reset that succeeds on an immediate retry.
        throw new Error(
          "Command failed: git fetch\n"
          + "fatal: unable to access 'https://github.com/acme/project.git/': "
          + "GnuTLS recv error (-110): The TLS connection was non-properly terminated.",
        );
      }
    });
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockImplementation(async (path: string) => path.includes("repositories")),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
      captureGit: vi.fn().mockResolvedValue(""),
      readPrivateFile: vi.fn().mockResolvedValue(""),
      removePath: vi.fn().mockResolvedValue(undefined),
      sleep: vi.fn().mockResolvedValue(undefined),
    });

    await manager.prepare({
      agentRunId: "agent_run_tls_retry",
      repository: {
        url: "https://github.com/acme/project.git",
        branch: "2026-HUMANTHR1100008",
        branchPolicy: { allowedBranches: ["*HUMANTHR*"] },
      },
      reportPhase: (event) => { phases.push(event); },
    });

    expect(fetchAttempts).toBe(2);
    expect(phases).toContainEqual(expect.objectContaining({ phase: "git.fetch", status: "succeeded" }));
  });

  it("does not retry a permanent git fetch failure", async () => {
    let fetchAttempts = 0;
    const runGit = vi.fn().mockImplementation(async (arguments_: string[]) => {
      if (!arguments_.includes("fetch")) return;
      fetchAttempts += 1;
      throw new Error("fatal: Authentication failed for 'https://github.com/acme/project.git/'");
    });
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockImplementation(async (path: string) => path.includes("repositories")),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
      captureGit: vi.fn().mockResolvedValue(""),
      readPrivateFile: vi.fn().mockResolvedValue(""),
      removePath: vi.fn().mockResolvedValue(undefined),
      sleep: vi.fn().mockResolvedValue(undefined),
    });

    await expect(manager.prepare({
      agentRunId: "agent_run_auth_failure",
      repository: {
        url: "https://github.com/acme/project.git",
        branch: "2026-HUMANTHR1100008",
        branchPolicy: { allowedBranches: ["*HUMANTHR*"] },
      },
    })).rejects.toThrow(/Authentication failed/u);

    expect(fetchAttempts).toBe(1);
  });

  it("uses one stable worktree for retries of the same repository task branch", async () => {
    const runGit = vi.fn().mockResolvedValue(undefined);
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockResolvedValue(false),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
    });
    const repository = {
      url: "https://git.example.com/acme/project.git",
      branch: "2026-HUMANTHR1100008",
      branchPolicy: { allowedBranches: ["*HUMANTHR*"] },
    };

    const first = await manager.prepare({ agentRunId: "agent_run:first", repository });
    const retry = await manager.prepare({ agentRunId: "agent_run:retry", repository });

    expect(first.cwd).toMatch(/^\/state\/worktrees\/task-[a-f0-9]{64}$/u);
    expect(retry.cwd).toBe(first.cwd);
  });

  it("creates one detached worktree per repository task branch from a cached approved branch", async () => {
    const runGit = vi.fn().mockResolvedValue(undefined);
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockResolvedValue(false),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
    });

    const cwd = await manager.prepare({
      agentRunId: "agent_run_1",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "task/2026-HUMANTHR1",
        branchPolicy: { allowedBranches: ["task/*"] },
      },
    });

    expect(cwd).toMatchObject({ cwd: stableWorktreePath("https://git.example.com/acme/project.git", "task/2026-HUMANTHR1"), gitEnvironment: { GIT_CONFIG_GLOBAL: "/state/gitconfig", GIT_TERMINAL_PROMPT: "0" } });
    expect(cwd.inspectDelivery).toEqual(expect.any(Function));
    const promptEnvironment = { env: { GIT_CONFIG_GLOBAL: "/state/gitconfig", GIT_TERMINAL_PROMPT: "0" } };
    expect(runGit).toHaveBeenNthCalledWith(2, ["clone", "--bare", "--", "https://git.example.com/acme/project.git", expect.stringMatching(/^\/state\/repositories\/[a-f0-9]{64}\.git$/u)], promptEnvironment);
    const cachePath = expect.stringMatching(/^\/state\/repositories\/[a-f0-9]{64}\.git$/u);
    expect(runGit).toHaveBeenNthCalledWith(3, ["config", "--global", "--add", "safe.directory", cachePath], promptEnvironment);
    expect(runGit).toHaveBeenNthCalledWith(4, ["--git-dir", cachePath, "config", "remote.origin.mirror", "false"], promptEnvironment);
    expect(runGit).toHaveBeenNthCalledWith(5, ["--git-dir", cachePath, "config", "--replace-all", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"], promptEnvironment);
    expect(runGit).toHaveBeenNthCalledWith(6, ["--git-dir", cachePath, "worktree", "prune", "--expire=now"], promptEnvironment);
    expect(runGit).toHaveBeenNthCalledWith(7, [
      "-C", cachePath,
      "fetch", "--prune", "--no-tags", "--refmap=", "origin",
      "+refs/heads/task/2026-HUMANTHR1:refs/remotes/origin/task/2026-HUMANTHR1",
    ], promptEnvironment);
    expect(runGit).toHaveBeenNthCalledWith(8, ["--git-dir", cachePath, "worktree", "add", "--force", "--detach", stableWorktreePath("https://git.example.com/acme/project.git", "task/2026-HUMANTHR1"), "origin/task/2026-HUMANTHR1"], promptEnvironment);
    expect(runGit).toHaveBeenNthCalledWith(9, ["config", "--global", "--add", "safe.directory", stableWorktreePath("https://git.example.com/acme/project.git", "task/2026-HUMANTHR1")], promptEnvironment);
  });

  it("passes the project Git credentials to the first platform rule synchronization", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-git-sync-credentials-"));
    const runGit = vi.fn(async (args: string[]) => {
      if (args.includes("merge-base")) throw new Error("task and source diverged");
    });
    const readGitFile = vi.fn().mockResolvedValue("rule");
    const captureGit = vi.fn().mockImplementation(async (args: string[]) => {
      if (args.includes("rev-parse") && args.includes("refs/remotes/origin/main")) return "a".repeat(40);
      if (args.includes("rev-parse") && args.includes("HEAD")) return "b".repeat(40);
      if (args.includes("ls-tree") && args.includes("--name-only")) return "AGENTS.md";
      if (args.includes("ls-tree")) return `100644 blob ${"c".repeat(40)}\tAGENTS.md`;
      if (args.includes("diff") && args.includes("--cached")) return "";
      return "";
    });
    const manager = createWorkerWorktreeManager({
      stateDirectory: join(root, "state"),
      exists: vi.fn().mockResolvedValue(false),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
      captureGit,
      readGitFile,
      readPrivateFile: vi.fn().mockRejectedValue(new Error("not found")),
      removePath: vi.fn().mockResolvedValue(undefined),
      writePrivateFile: vi.fn().mockResolvedValue(undefined),
      environment: { PATH: process.env.PATH ?? "/usr/bin" },
    });

    const prepared = await manager.prepare({
      agentRunId: "agent_run_sync_credentials",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "task/2026-HUMANTHR1",
        sync: { version: 1, remote: "origin", policy: "merge_source", branch: "main" },
        branchPolicy: { allowedBranches: ["task/*", "main"] },
      },
      environment: { HT_GIT_USERNAME: "worker", HT_GIT_SECRET: "secret" },
    });

    try {
      await mkdir(prepared.cwd, { recursive: true });
      await mkdir(join(prepared.cwd, ".git"), { recursive: true });
      await prepared.syncGit?.({ branch: "main" });

      expect(runGit).toHaveBeenCalledWith(
        expect.arrayContaining(["fetch"]),
        { env: expect.objectContaining({ HT_GIT_USERNAME: "worker", HT_GIT_SECRET: "secret" }) },
      );
      expect(runGit).toHaveBeenCalledWith(
        expect.arrayContaining(["restore", "--source", "a".repeat(40)]),
        { env: expect.objectContaining({ HT_GIT_USERNAME: "worker", HT_GIT_SECRET: "secret" }) },
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses the automatic commit identity for rule synchronization through manager-injected Git execution", async () => {
    const root = await mkdtemp(join(tmpdir(), "humanthread-git-sync-identity-"));
    try {
      const remote = join(root, "remote.git");
      const seed = join(root, "seed");
      await git(root, "init", "--bare", "--initial-branch=main", remote);
      await git(root, "init", "--initial-branch=main", seed);
      await writeFile(join(seed, "AGENTS.md"), "rule v1\n");
      await git(seed, "add", "AGENTS.md");
      await git(seed, "commit", "-m", "rules v1");
      await git(seed, "remote", "add", "origin", remote);
      await git(seed, "push", "origin", "main");
      await git(seed, "checkout", "-b", "task/JT100033");
      await writeFile(join(seed, "task.txt"), "task work\n");
      await git(seed, "add", "."); await git(seed, "commit", "-m", "task work");
      await git(seed, "push", "origin", "task/JT100033");
      await git(seed, "checkout", "main");
      await writeFile(join(seed, "AGENTS.md"), "rule v2\n");
      await git(seed, "commit", "-am", "rules v2");
      await git(seed, "push", "origin", "main");

      const runGit = vi.fn(async (args: string[], options?: { env: NodeJS.ProcessEnv }) => {
        const executableArgs = args.map((argument) => (
          argument === "https://git.example.com/acme/project.git" ? remote : argument
        ));
        if (args[0] === "clone") {
          await execFileAsync("git", executableArgs, { env: options?.env ?? process.env });
          await execFileAsync(
            "git",
            ["--git-dir", args.at(-1) ?? "", "remote", "set-url", "origin", remote],
            { env: options?.env ?? process.env },
          );
          return;
        }
        await execFileAsync("git", executableArgs, { env: options?.env ?? process.env });
      });
      const manager = createWorkerWorktreeManager({
        stateDirectory: join(root, "state"),
        runGit,
        captureGit: async (args, env) => (
          await execFileAsync("git", args, { env: restrictiveGitEnvironment(env) })
        ).stdout.trim(),
        environment: { PATH: process.env.PATH },
      });

      const prepared = await manager.prepare({
        agentRunId: "agent_run_sync_identity",
        repository: {
          url: "https://git.example.com/acme/project.git",
          branch: "task/JT100033",
          sync: { version: 1, remote: "origin", policy: "merge_source", branch: "main" },
          branchPolicy: { allowedBranches: ["task/*", "main"] },
        },
      });
      await prepared.syncGit?.({ branch: "main" });

      expect(await readFile(join(prepared.cwd, "AGENTS.md"), "utf8")).toBe("rule v2\n");
      expect(await git(prepared.cwd, "log", "-1", "--format=%an <%ae>")).toBe("HumanThread Worker <worker@humanthread.local>");
      expect(await git(prepared.cwd, "status", "--porcelain")).toBe("");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("pushes the final detached Worker HEAD before inspecting Git delivery", async () => {
    const runGit = vi.fn().mockResolvedValue(undefined);
    const captureGit = vi.fn(async (args: string[]) => {
      if (args.includes("refs/remotes/origin/task/2026-HUMANTHR1")) return "delivered-commit";
      if (args.includes("HEAD")) return "delivered-commit";
      if (args.includes("status")) return "";
      return "";
    });
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockResolvedValue(false),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
      captureGit,
    });

    const prepared = await manager.prepare({
      agentRunId: "agent_run_delivery",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "task/2026-HUMANTHR1",
        branchPolicy: { allowedBranches: ["task/*"] },
      },
    });

    await prepared.inspectDelivery?.();

    expect(runGit).toHaveBeenCalledWith(
      ["-C", stableWorktreePath("https://git.example.com/acme/project.git", "task/2026-HUMANTHR1"), "push", "origin", "HEAD:refs/heads/task/2026-HUMANTHR1"],
      expect.anything(),
    );
  });

  it("reuses a clean worktree only when its assignment metadata matches", async () => {
    const runGit = vi.fn().mockResolvedValue(undefined);
    const readPrivateFile = vi.fn().mockResolvedValue(JSON.stringify({
      version: 1,
      cache: "/state/repositories/63b7c4000e53ce1bb689a1bc60ca759ddda5ff381ed974b7e73e5d1e6bd64f96.git",
      repositoryUrl: "https://git.example.com/acme/project.git",
      branch: "main",
      identity: "74c234add7078d130221d22dc91a32af56e84b55bcb680a29e2f15c060606d47",
      baseCommit: "remote-task-commit",
    }));
    const captureGit = vi.fn(async (args: string[]) => {
      if (args.includes("list")) return `worktree ${stableWorktreePath("https://git.example.com/acme/project.git", "main")}`;
      if (args.includes("refs/remotes/origin/main")) return "remote-task-commit";
      if (args.includes("merge-base")) return "";
      if (args.includes("HEAD")) return "remote-task-commit";
      return "";
    });
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockResolvedValue(true),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
      readPrivateFile,
      captureGit,
      environment: { PATH: "/usr/bin" },
    });

    const result = await manager.prepare({
      agentRunId: "agent_run_reuse",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "main",
        branchPolicy: { allowedBranches: ["main"] },
      },
    });

    expect(result.cwd).toBe(stableWorktreePath("https://git.example.com/acme/project.git", "main"));
    expect(runGit).not.toHaveBeenCalledWith(expect.arrayContaining(["worktree", "add"]), expect.anything());
    expect(captureGit).toHaveBeenCalledWith([
      "-C",
      stableWorktreePath("https://git.example.com/acme/project.git", "main"),
      "status",
      "--porcelain",
      "--",
      ".",
      ":(exclude).humanthread.lock",
    ], expect.anything());
  });

  it("reuses a worktree that still holds uncommitted work from an earlier stage", async () => {
    const runGit = vi.fn().mockResolvedValue(undefined);
    const removePath = vi.fn().mockResolvedValue(undefined);
    const readPrivateFile = vi.fn().mockResolvedValue(JSON.stringify({
      version: 1,
      cache: "/state/repositories/63b7c4000e53ce1bb689a1bc60ca759ddda5ff381ed974b7e73e5d1e6bd64f96.git",
      repositoryUrl: "https://git.example.com/acme/project.git",
      branch: "main",
      identity: "74c234add7078d130221d22dc91a32af56e84b55bcb680a29e2f15c060606d47",
      baseCommit: "remote-task-commit",
    }));
    const captureGit = vi.fn(async (args: string[]) => {
      if (args.includes("list")) return `worktree ${stableWorktreePath("https://git.example.com/acme/project.git", "main")}`;
      if (args.includes("refs/remotes/origin/main")) return "remote-task-commit";
      if (args.includes("merge-base")) return "";
      if (args.includes("HEAD")) return "remote-task-commit";
      if (args.includes("status")) return "?? working/current/chapter-019-draft.md";
      return "";
    });
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockResolvedValue(true),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
      removePath,
      readPrivateFile,
      captureGit,
      environment: { PATH: "/usr/bin" },
    });

    const result = await manager.prepare({
      agentRunId: "agent_run_pending_work",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "main",
        branchPolicy: { allowedBranches: ["main"] },
      },
    });

    // A later stage of the same task must continue in the same checkout.
    // Discarding the directory here is what destroyed the chapter drafts.
    expect(result.cwd).toBe(stableWorktreePath("https://git.example.com/acme/project.git", "main"));
    expect(removePath).not.toHaveBeenCalled();
    expect(runGit).not.toHaveBeenCalledWith(expect.arrayContaining(["worktree", "remove", "--force"]), expect.anything());
    expect(runGit).not.toHaveBeenCalledWith(expect.arrayContaining(["worktree", "add"]), expect.anything());
  });

  it("quarantines a dirty worktree instead of deleting uncommitted work when it cannot be reused", async () => {
    const runGit = vi.fn().mockResolvedValue(undefined);
    const removePath = vi.fn().mockResolvedValue(undefined);
    const worktree = stableWorktreePath("https://git.example.com/acme/project.git", "main");
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockImplementation(async (path: string) => path.includes("repositories") || path === worktree),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
      removePath,
      readPrivateFile: vi.fn().mockRejectedValue(new Error("metadata missing")),
      captureGit: vi.fn(async (args: string[]) => {
        if (args.includes("status")) return " M working/current/chapter-019-draft.md";
        if (args.includes("list")) return "";
        return "";
      }),
      environment: { PATH: "/usr/bin" },
    });

    await manager.prepare({
      agentRunId: "agent_run_quarantine",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "main",
        branchPolicy: { allowedBranches: ["main"] },
      },
    });

    // Uncommitted agent output must survive a forced rebuild as a recoverable
    // directory rather than being permanently removed.
    const quarantineCall = runGit.mock.calls.find(([args]) => args.includes("move"));
    expect(quarantineCall?.[0]).toEqual(expect.arrayContaining(["worktree", "move"]));
    expect(String(quarantineCall?.[0][5])).toMatch(/-preserved-/u);
    expect(removePath).not.toHaveBeenCalledWith(worktree);
  });

  it("does not reuse a clean worktree when its checkout is stale against the remote branch", async () => {
    const runGit = vi.fn().mockResolvedValue(undefined);
    const removePath = vi.fn().mockResolvedValue(undefined);
    const readPrivateFile = vi.fn().mockResolvedValue(JSON.stringify({
      version: 1,
      cache: "/state/repositories/63b7c4000e53ce1bb689a1bc60ca759ddda5ff381ed974b7e73e5d1e6bd64f96.git",
      repositoryUrl: "https://git.example.com/acme/project.git",
      branch: "2026-HUMANTHR1100008",
      identity: "74c234add7078d130221d22dc91a32af56e84b55bcb680a29e2f15c060606d47",
      baseCommit: "remote-task-commit",
    }));
    let headReads = 0;
    const captureGit = vi.fn(async (args: string[]) => {
      if (args.includes("list")) return "worktree /state/worktrees/agent_run_stale_checkout";
      if (args.includes("status")) return "";
      if (args.includes("refs/remotes/origin/2026-HUMANTHR1100008")) return "remote-task-commit";
      if (args.includes("merge-base")) throw new Error("not an ancestor");
      if (args.includes("HEAD")) return headReads++ === 0 ? "main-commit" : "remote-task-commit";
      return "";
    });
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockResolvedValue(true),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
      removePath,
      readPrivateFile,
      captureGit,
      environment: { PATH: "/usr/bin" },
    });

    await manager.prepare({
      agentRunId: "agent_run_stale_checkout",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "2026-HUMANTHR1100008",
        branchPolicy: { allowedBranches: ["*HUMANTHR*"] },
      },
    });

    expect(removePath).toHaveBeenCalledWith(stableWorktreePath("https://git.example.com/acme/project.git", "2026-HUMANTHR1100008"));
    expect(runGit).toHaveBeenCalledWith(expect.arrayContaining(["worktree", "add"]), expect.anything());
  });

  it("cleans an unverified stale worktree before creating a fresh one", async () => {
    const runGit = vi.fn().mockResolvedValue(undefined);
    const removePath = vi.fn().mockResolvedValue(undefined);
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockResolvedValue(true),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
      removePath,
      readPrivateFile: vi.fn().mockRejectedValue(new Error("metadata missing")),
      writePrivateFile: vi.fn().mockResolvedValue(undefined),
    });

    await manager.prepare({
      agentRunId: "agent_run_stale",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "main",
        branchPolicy: { allowedBranches: ["main"] },
      },
    });

    expect(runGit).toHaveBeenCalledWith([
      "--git-dir", expect.stringMatching(/^\/state\/repositories\/[a-f0-9]{64}\.git$/u),
      "worktree", "remove", "--force", stableWorktreePath("https://git.example.com/acme/project.git", "main"),
    ], expect.anything());
    expect(removePath).toHaveBeenCalledWith(stableWorktreePath("https://git.example.com/acme/project.git", "main"));
    expect(runGit).toHaveBeenCalledWith(expect.arrayContaining(["worktree", "add"]), expect.anything());
  });

  it("writes reusable metadata only after Git has created the worktree", async () => {
    const exists = vi.fn().mockResolvedValue(false);
    const writePrivateFile = vi.fn().mockResolvedValue(undefined);
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists,
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit: vi.fn().mockResolvedValue(undefined),
      writePrivateFile,
    });

    await manager.prepare({
      agentRunId: "agent_run_no_sidecar",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "main",
        branchPolicy: { allowedBranches: ["main"] },
      },
    });

    expect(writePrivateFile).not.toHaveBeenCalledWith(
      `${stableWorktreePath("https://git.example.com/acme/project.git", "main")}.metadata.json`,
      expect.any(String),
    );
  });

  it("fetches a shared branch through its remote-tracking ref", async () => {
    const runGit = vi.fn().mockResolvedValue(undefined);
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockResolvedValue(false),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
    });

    await manager.prepare({
      agentRunId: "agent_run_2",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "2026-HUMANTHR1100008",
        branchPolicy: { allowedBranches: ["*HUMANTHR*"] },
      },
    });

    const cache = expect.stringMatching(/^\/state\/repositories\/[a-f0-9]{64}\.git$/u);
    expect(runGit).toHaveBeenCalledWith([
      "-C", cache,
      "fetch", "--prune", "--no-tags", "--refmap=", "origin",
      "+refs/heads/2026-HUMANTHR1100008:refs/remotes/origin/2026-HUMANTHR1100008",
    ], expect.anything());
    expect(runGit).toHaveBeenCalledWith([
      "--git-dir", cache,
      "worktree", "add", "--force", "--detach", stableWorktreePath("https://git.example.com/acme/project.git", "2026-HUMANTHR1100008"), "origin/2026-HUMANTHR1100008",
    ], expect.anything());
  });

  it("creates a missing task branch from the default remote base", async () => {
    const runGit = vi.fn().mockImplementation(async (args: string[]) => {
      if (args.includes("+refs/heads/2026-HUMANTHR1100008:refs/remotes/origin/2026-HUMANTHR1100008")) {
        throw new Error("fatal: couldn't find remote ref refs/heads/2026-HUMANTHR1100008");
      }
    });
    const captureGit = vi.fn(async (args: string[]) => {
      if (args.includes("refs/remotes/origin/main")) return "base-main-commit";
      if (args.includes("HEAD")) return "base-main-commit";
      return "";
    });
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockResolvedValue(false),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
      captureGit,
    });

    await manager.prepare({
      agentRunId: "agent_run_missing_task_branch",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "2026-HUMANTHR1100008",
        branchPolicy: { allowedBranches: ["*HUMANTHR*"] },
      },
    });

    expect(runGit).toHaveBeenCalledWith([
      "-C", expect.stringMatching(/^\/state\/repositories\/[a-f0-9]{64}\.git$/u),
      "fetch", "--prune", "--no-tags", "--refmap=", "origin",
      "+refs/heads/*:refs/remotes/origin/*",
    ], expect.anything());
    expect(runGit).toHaveBeenCalledWith([
      "--git-dir", expect.any(String),
      "worktree", "add", "--force", "--detach",
      stableWorktreePath("https://git.example.com/acme/project.git", "2026-HUMANTHR1100008"),
      "origin/main",
    ], expect.anything());
  });

  it("checks out a task branch detached so an existing task branch cannot redirect execution to main", async () => {
    const runGit = vi.fn().mockResolvedValue(undefined);
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockResolvedValue(false),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
    });

    await manager.prepare({
      agentRunId: "agent_run_detached_task_checkout",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "2026-HUMANTHR1100008",
        branchPolicy: { allowedBranches: ["*HUMANTHR*"] },
      },
    });

    expect(runGit).toHaveBeenCalledWith([
      "--git-dir", expect.stringMatching(/^\/state\/repositories\/[a-f0-9]{64}\.git$/u),
      "worktree", "add", "--force", "--detach",
      stableWorktreePath("https://git.example.com/acme/project.git", "2026-HUMANTHR1100008"),
      "origin/2026-HUMANTHR1100008",
    ], expect.anything());
    expect(runGit).not.toHaveBeenCalledWith(expect.arrayContaining([
      "branch", "2026-HUMANTHR1100008",
    ]), expect.anything());
  });

  it("migrates a registered legacy AgentRun worktree to the stable task path", async () => {
    const repository = {
      url: "https://git.example.com/acme/project.git",
      branch: "2026-HUMANTHR1100008",
      branchPolicy: { allowedBranches: ["*HUMANTHR*"] },
    };
    const legacyWorktree = "/state/worktrees/agent_run_stale";
    const stableWorktree = stableWorktreePath(repository.url, repository.branch);
    const cache = "/state/repositories/63b7c4000e53ce1bb689a1bc60ca759ddda5ff381ed974b7e73e5d1e6bd64f96.git";
    const paths = new Set([cache, legacyWorktree]);
    const runGit = vi.fn(async (args: string[]) => {
      if (args.includes("move")) {
        paths.delete(legacyWorktree);
        paths.add(stableWorktree);
      }
    });
    const captureGit = vi.fn(async (args: string[]) => {
      if (args.includes("list")) {
        const worktree = paths.has(stableWorktree) ? stableWorktree : legacyWorktree;
        return `worktree ${worktree}\nbranch refs/heads/2026-HUMANTHR1100008`;
      }
      if (args.includes("status")) return "";
      if (args.includes("refs/remotes/origin/2026-HUMANTHR1100008")) return "base-task-commit";
      if (args.includes("HEAD")) return "base-task-commit";
      if (args.includes("merge-base")) return "";
      return "";
    });
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockImplementation(async (path: string) => paths.has(path)),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
      captureGit,
      readPrivateFile: vi.fn().mockResolvedValue(JSON.stringify({
        version: 1,
        cache,
        repositoryUrl: repository.url,
        branch: repository.branch,
        identity: "74c234add7078d130221d22dc91a32af56e84b55bcb680a29e2f15c060606d47",
        baseCommit: "base-task-commit",
      })),
      writePrivateFile: vi.fn().mockResolvedValue(undefined),
      environment: { PATH: "/usr/bin" },
    });

    const prepared = await manager.prepare({ agentRunId: "agent_run_stale", repository });

    expect(prepared.cwd).toBe(stableWorktree);
    expect(runGit).toHaveBeenCalledWith(
      ["--git-dir", cache, "worktree", "move", legacyWorktree, stableWorktree],
      expect.anything(),
    );
    expect(runGit).not.toHaveBeenCalledWith(expect.arrayContaining(["worktree", "add"]), expect.anything());
  });

  it("does not delete a worktree for an unrelated fetch failure", async () => {
    const runGit = vi.fn().mockImplementation(async (args: string[]) => {
      if (args.includes("fetch")) throw new Error("remote: repository unavailable");
    });
    const removePath = vi.fn().mockResolvedValue(undefined);
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockImplementation(async (path: string) => path.includes("repositories/")),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
      removePath,
      readPrivateFile: vi.fn().mockRejectedValue(new Error("stale metadata")),
      captureGit: vi.fn().mockResolvedValue("worktree /state/worktrees/agent_run_network"),
      environment: { PATH: "/usr/bin" },
    });

    await expect(manager.prepare({
      agentRunId: "agent_run_network",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "2026-HUMANTHR1100008",
        branchPolicy: { allowedBranches: ["*HUMANTHR*"] },
      },
    })).rejects.toThrow("repository unavailable");
    expect(removePath).not.toHaveBeenCalled();
  });

  it("does not remove the stable task worktree when Git reports it is checked out", async () => {
    const repository = {
      url: "https://git.example.com/acme/project.git",
      branch: "2026-HUMANTHR1100008",
      branchPolicy: { allowedBranches: ["*HUMANTHR*"] },
    };
    const stableWorktree = stableWorktreePath(repository.url, repository.branch);
    const cache = "/state/repositories/63b7c4000e53ce1bb689a1bc60ca759ddda5ff381ed974b7e73e5d1e6bd64f96.git";
    const runGit = vi.fn().mockImplementation(async (args: string[]) => {
      if (args.includes("fetch")) throw new Error(`fatal: refusing to fetch into branch 'refs/heads/${repository.branch}' checked out at '${stableWorktree}'`);
    });
    const removePath = vi.fn().mockResolvedValue(undefined);
    const captureGit = vi.fn(async (args: string[]) => {
      if (args.includes("list")) return `worktree ${stableWorktree}\nbranch refs/heads/${repository.branch}`;
      if (args.includes("status")) return "";
      if (args.includes("refs/remotes/origin/2026-HUMANTHR1100008")) return "base-task-commit";
      if (args.includes("HEAD")) return "base-task-commit";
      if (args.includes("merge-base")) return "";
      return "";
    });
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockResolvedValue(true),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
      removePath,
      captureGit,
      readPrivateFile: vi.fn().mockResolvedValue(JSON.stringify({
        version: 1,
        cache,
        repositoryUrl: repository.url,
        branch: repository.branch,
        identity: "74c234add7078d130221d22dc91a32af56e84b55bcb680a29e2f15c060606d47",
        baseCommit: "base-task-commit",
      })),
      environment: { PATH: "/usr/bin" },
    });

    await expect(manager.prepare({ agentRunId: "agent_run_checked_out", repository }))
      .rejects.toThrow(/refusing to fetch into branch/u);
    expect(removePath.mock.calls.map(([path]) => path)).not.toContain(stableWorktree);
    expect(runGit).not.toHaveBeenCalledWith(
      ["--git-dir", cache, "worktree", "remove", "--force", stableWorktree],
      expect.anything(),
    );
  });

  it("rejects a worktree whose checkout does not match the fetched task branch", async () => {
    const runGit = vi.fn().mockResolvedValue(undefined);
    const captureGit = vi.fn(async (args: string[]) => {
      if (args.includes("rev-parse") && args.includes("refs/remotes/origin/2026-HUMANTHR1100008")) return "base-task-commit";
      if (args.includes("rev-parse") && args.includes("HEAD")) return "main-commit";
      return "";
    });
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockResolvedValue(false),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
      captureGit,
    });

    await expect(manager.prepare({
      agentRunId: "agent_run_mismatched_checkout",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "2026-HUMANTHR1100008",
        branchPolicy: { allowedBranches: ["*HUMANTHR*"] },
      },
    })).rejects.toMatchObject({ code: "worktree_checkout_mismatch" });
    expect(runGit).toHaveBeenLastCalledWith(
      ["--git-dir", expect.stringMatching(/^\/state\/repositories\/[a-f0-9]{64}\.git$/u), "worktree", "remove", "--force", stableWorktreePath("https://git.example.com/acme/project.git", "2026-HUMANTHR1100008")],
      expect.anything(),
    );
  });

  it("retains the stable task worktree after the assignment finishes", async () => {
    const runGit = vi.fn().mockResolvedValue(undefined);
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockResolvedValue(false),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
    });

    const prepared = await manager.prepare({
      agentRunId: "agent_run_cleanup",
      repository: { url: "https://git.example.com/acme/project.git", branch: "main", branchPolicy: { allowedBranches: ["main"] } },
    });
    await prepared.cleanup?.();

    expect(prepared.cleanup).toBeUndefined();
    expect(runGit).not.toHaveBeenCalledWith(
      expect.arrayContaining(["worktree", "remove", "--force"]),
      expect.anything(),
    );
  });

  it("不同Run复用同任务分支时竞争同一把分支锁", async () => {
    const acquire = vi.fn().mockResolvedValue(vi.fn().mockResolvedValue(undefined));
    const manager = createWorkerWorktreeManager({ stateDirectory: "/state", runtime: "kubernetes", exists: vi.fn().mockResolvedValue(false), mkdir: vi.fn(), runGit: vi.fn(), acquireTaskLock: acquire });
    const repository = { url: "https://git.example.com/acme/project.git", branch: "task/test", branchPolicy: { allowedBranches: ["task/*"] } };
    const first = await manager.prepare({ agentRunId: "a", workspaceKey: "run_a", repository }); await first.cleanup?.();
    const second = await manager.prepare({ agentRunId: "b", workspaceKey: "run_b", repository }); await second.cleanup?.();
    expect(acquire.mock.calls[0]![0]).toBe(acquire.mock.calls[1]![0]);
  });

  it("取得任务锁失败时不读取或清理工作树", async () => {
    const runGit = vi.fn();
    const manager = createWorkerWorktreeManager({ stateDirectory: "/state", runtime: "kubernetes",
      exists: vi.fn().mockResolvedValue(true), mkdir: vi.fn(), runGit,
      acquireTaskLock: vi.fn().mockRejectedValue(Object.assign(new Error("occupied"), { code: "task_workspace_locked" })),
      sleep: async () => undefined,
    });
    await expect(manager.prepare({ agentRunId: "new", repository: { url: "https://git.example.com/acme/project.git", branch: "task/test", branchPolicy: { allowedBranches: ["task/*"] } } }))
      .rejects.toMatchObject({ code: "task_workspace_locked" });
    expect(runGit).not.toHaveBeenCalled();
  });

  it("准备期间撤销后停止后续Git操作并释放锁", async () => {
    let revoked = false;
    const cleanup = vi.fn().mockResolvedValue(undefined);
    const runGit = vi.fn(async () => { revoked = true; });
    const manager = createWorkerWorktreeManager({ stateDirectory: "/state", runtime: "kubernetes",
      exists: vi.fn().mockResolvedValue(false), mkdir: vi.fn(), writePrivateFile: vi.fn(), runGit,
      acquireTaskLock: vi.fn().mockResolvedValue(cleanup),
    });
    await expect(manager.prepare({ agentRunId: "old", repository: { url: "https://git.example.com/acme/project.git", branch: "task/test", branchPolicy: { allowedBranches: ["task/*"] } },
      assertActive: () => { if (revoked) throw Object.assign(new Error("revoked"), { code: "stale_lease" }); },
    })).rejects.toMatchObject({ code: "stale_lease" });
    expect(runGit).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it("准备时等待已撤销执行释放锁后继续", async () => {
    const release = vi.fn().mockResolvedValue(undefined);
    const acquire = vi.fn().mockRejectedValueOnce(Object.assign(new Error("old owner stopping"), { code: "task_workspace_locked" })).mockResolvedValue(release);
    const manager = createWorkerWorktreeManager({ stateDirectory: "/state", runtime: "kubernetes",
      exists: vi.fn().mockResolvedValue(false), mkdir: vi.fn(), runGit: vi.fn(), acquireTaskLock: acquire,
      sleep: async () => undefined,
    });
    const prepared = await manager.prepare({ agentRunId: "new", repository: { url: "https://git.example.com/acme/project.git", branch: "task/test", branchPolicy: { allowedBranches: ["task/*"] } } });
    expect(acquire).toHaveBeenCalledTimes(2);
    await prepared.cleanup?.(); expect(release).toHaveBeenCalledOnce();
  });

  it("在 Kubernetes 共享存储模式下为任务工作树取得排他锁并在清理时释放", async () => {
    const runGit = vi.fn().mockResolvedValue(undefined);
    const release = vi.fn().mockResolvedValue(undefined);
    const acquire = vi.fn().mockResolvedValue(release);
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      runtime: "kubernetes",
      taskRoot: "/var/lib/humanthread/tasks",
      exists: vi.fn().mockResolvedValue(false),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
      acquireTaskLock: acquire,
    });

    const prepared = await manager.prepare({
      agentRunId: "agent_run_k8s",
      repository: { url: "https://git.example.com/acme/project.git", branch: "task/2026-HUMANTHR1", branchPolicy: { allowedBranches: ["task/*"] } },
    });

    expect(acquire).toHaveBeenCalledWith(expect.stringMatching(/^\/var\/lib\/humanthread\/tasks\/task-[a-f0-9]{64}\.humanthread\.lock$/u), "agent_run_k8s");
    await prepared.cleanup?.();
    expect(release).toHaveBeenCalledOnce();
  });

  it("accepts platform AgentRun identifiers containing a colon", async () => {
    const runGit = vi.fn().mockResolvedValue(undefined);
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockResolvedValue(false),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
    });

    await expect(manager.prepare({
      agentRunId: "agent_run:4345e642c241908e2bed199f12410f6e01415621527c54fc3bf8f81f2827414e",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "main",
        branchPolicy: { allowedBranches: ["main"] },
      },
    })).resolves.toMatchObject({ cwd: stableWorktreePath("https://git.example.com/acme/project.git", "main") });
  });

  it("rejects a branch outside the frozen policy before invoking Git", async () => {
    const runGit = vi.fn();
    const manager = createWorkerWorktreeManager({ stateDirectory: "/state", exists: vi.fn(), mkdir: vi.fn(), runGit });
    await expect(manager.prepare({
      agentRunId: "agent_run_1",
      repository: { url: "https://git.example.com/acme/project.git", branch: "main", branchPolicy: { allowedBranches: ["task/1"] } },
    })).rejects.toMatchObject({ code: "configuration_required" });
    expect(runGit).not.toHaveBeenCalled();
  });

  it("disables interactive HTTPS credential prompts when no Git secret is injected", async () => {
    const runGit = vi.fn().mockResolvedValue(undefined);
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockResolvedValue(false),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
      writePrivateFile: vi.fn().mockResolvedValue(undefined),
      environment: { PATH: "/usr/bin" },
    });

    const result = await manager.prepare({
      agentRunId: "agent_run_1",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "main",
        branchPolicy: { allowedBranches: ["main"] },
      },
    });

    expect(result).toMatchObject({
      cwd: stableWorktreePath("https://git.example.com/acme/project.git", "main"),
      gitEnvironment: { GIT_CONFIG_GLOBAL: "/state/gitconfig", GIT_TERMINAL_PROMPT: "0" },
    });
    expect(runGit).toHaveBeenCalledWith(expect.any(Array), {
      env: expect.objectContaining({ GIT_TERMINAL_PROMPT: "0" }),
    });
  });

  it("rejects SSH URLs that embed userinfo", async () => {
    const runGit = vi.fn();
    const manager = createWorkerWorktreeManager({ stateDirectory: "/state", exists: vi.fn(), mkdir: vi.fn(), runGit });
    await expect(manager.prepare({
      agentRunId: "agent_run_1",
      repository: {
        url: "ssh://user:password@git.example.com/acme/project.git",
        branch: "main",
        branchPolicy: { allowedBranches: ["main"] },
      },
    })).rejects.toMatchObject({ code: "configuration_required" });
    expect(runGit).not.toHaveBeenCalled();
  });

  it("uses a private askpass script for injected HTTPS credentials without writing the secret", async () => {
    const runGit = vi.fn().mockResolvedValue(undefined);
    const writePrivateFile = vi.fn().mockResolvedValue(undefined);
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockResolvedValue(false),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
      writePrivateFile,
      environment: { HT_GIT_USERNAME: "worker-user", HT_GIT_SECRET: "git-secret-value" },
    });

    await manager.prepare({
      agentRunId: "agent_run_1",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "main",
        branchPolicy: { allowedBranches: ["main"] },
      },
    });

    expect(writePrivateFile).toHaveBeenCalledWith("/state/git-askpass.sh", expect.stringContaining("HT_GIT_SECRET"));
    expect(JSON.stringify(writePrivateFile.mock.calls)).not.toContain("git-secret-value");
    expect(runGit).toHaveBeenCalledWith(expect.any(Array), {
      env: expect.objectContaining({
        GIT_ASKPASS: "/state/git-askpass.sh",
        GIT_TERMINAL_PROMPT: "0",
        HT_GIT_USERNAME: "worker-user",
        HT_GIT_SECRET: "git-secret-value",
      }),
    });
  });

  it("prefers HT_GIT_TOKEN over HT_GIT_PASSWORD for legacy password-slot credentials", async () => {
    const runGit = vi.fn().mockResolvedValue(undefined);
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockResolvedValue(false),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
      writePrivateFile: vi.fn().mockResolvedValue(undefined),
      environment: {
        HT_GIT_USERNAME: "worker-user",
        HT_GIT_TOKEN: "project-token",
        HT_GIT_PASSWORD: "account-password",
      },
    });

    await manager.prepare({
      agentRunId: "agent_run_1",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "main",
        branchPolicy: { allowedBranches: ["main"] },
      },
    });

    expect(runGit).toHaveBeenCalledWith(expect.any(Array), {
      env: expect.objectContaining({ HT_GIT_SECRET: "project-token" }),
    });
    expect(JSON.stringify(runGit.mock.calls)).not.toContain("account-password");
  });

  it("returns the explicit Git environment for app-server tools without ambient model settings", async () => {
    const runGit = vi.fn().mockResolvedValue(undefined);
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockResolvedValue(false),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit,
      writePrivateFile: vi.fn().mockResolvedValue(undefined),
      environment: {
        PATH: "/usr/bin",
        OPENAI_API_KEY: "ambient-key",
        HT_GIT_USERNAME: "worker-user",
        HT_GIT_TOKEN: "git-token-value",
      },
    });

    const result = await manager.prepare({
      agentRunId: "agent_run_1",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "main",
        branchPolicy: { allowedBranches: ["main"] },
      },
    });

    expect(result).toMatchObject({
      cwd: stableWorktreePath("https://git.example.com/acme/project.git", "main"),
      gitEnvironment: {
        GIT_CONFIG_GLOBAL: "/state/gitconfig",
        PATH: "/usr/bin",
        GIT_ASKPASS: "/state/git-askpass.sh",
        GIT_TERMINAL_PROMPT: "0",
        HT_GIT_USERNAME: "worker-user",
        HT_GIT_SECRET: "git-token-value",
      },
    });
    expect(JSON.stringify(result)).not.toContain("ambient-key");
  });

  it("forwards an explicit commit identity to the isolated app-server environment", async () => {
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn().mockResolvedValue(false),
      mkdir: vi.fn().mockResolvedValue(undefined),
      runGit: vi.fn().mockResolvedValue(undefined),
      writePrivateFile: vi.fn().mockResolvedValue(undefined),
      environment: {
        GIT_AUTHOR_NAME: "HumanThread Worker",
        GIT_AUTHOR_EMAIL: "worker@example.com",
      },
    });

    const result = await manager.prepare({
      agentRunId: "agent_run_1",
      repository: {
        url: "ssh://git.example.com/acme/project.git",
        branch: "main",
        branchPolicy: { allowedBranches: ["main"] },
      },
    });

    expect(result).toMatchObject({
      cwd: stableWorktreePath("ssh://git.example.com/acme/project.git", "main"),
      gitEnvironment: {
        GIT_CONFIG_GLOBAL: "/state/gitconfig",
        GIT_AUTHOR_NAME: "HumanThread Worker",
        GIT_AUTHOR_EMAIL: "worker@example.com",
        GIT_COMMITTER_NAME: "HumanThread Worker",
        GIT_COMMITTER_EMAIL: "worker@example.com",
      },
    });
  });

  it("rejects a partial Git commit identity before invoking Git", async () => {
    const runGit = vi.fn();
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn(),
      mkdir: vi.fn(),
      runGit,
      environment: { GIT_AUTHOR_NAME: "HumanThread Worker" },
    });

    await expect(manager.prepare({
      agentRunId: "agent_run_1",
      repository: {
        url: "ssh://git.example.com/acme/project.git",
        branch: "main",
        branchPolicy: { allowedBranches: ["main"] },
      },
    })).rejects.toMatchObject({ code: "configuration_required" });
    expect(runGit).not.toHaveBeenCalled();
  });

  it("rejects partial injected Git credentials before invoking Git", async () => {
    const runGit = vi.fn();
    const manager = createWorkerWorktreeManager({
      stateDirectory: "/state",
      exists: vi.fn(),
      mkdir: vi.fn(),
      runGit,
      environment: { HT_GIT_USERNAME: "worker-user" },
    });

    await expect(manager.prepare({
      agentRunId: "agent_run_1",
      repository: {
        url: "https://git.example.com/acme/project.git",
        branch: "main",
        branchPolicy: { allowedBranches: ["main"] },
      },
    })).rejects.toMatchObject({ code: "configuration_required" });
    expect(runGit).not.toHaveBeenCalled();
  });
});
