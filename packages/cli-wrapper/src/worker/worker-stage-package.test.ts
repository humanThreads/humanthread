import { chmod, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { createStagePackageFileGroup, type ProjectLoopManifestV2 } from "@humanthread/project-loop-sync";
import { createWorkerRuntime, type LinuxWorkerAssignment } from "./worker-runtime";

const stagePath = ".humanthread/loops/task/subloops/freeze";
const stageRef = { loopDefinitionId: "loop_task", loopVersionId: "version_1", nodeId: "node_freeze", subloopId: "node_freeze" };
const result = { execId: "main", status: "SUCCESS", issueType: "NONE", summary: "冻结完成", confidence: 0.95, evidence: ["report.json"], artifacts: ["report.json"], checkpoint: { branch: "task/JT100033", commit: "a".repeat(40) } };

async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), "ht-pinned-stage-"));
  const group = createStagePackageFileGroup({ loopId: "loop_task", subloopId: "node_freeze", path: stagePath, label: "冻结章节" });
  for (const file of group.files) {
    await mkdir(dirname(join(cwd, file.path)), { recursive: true });
    await writeFile(join(cwd, file.path), file.content);
  }
  const stage = {
    schemaVersion: 2, loopId: "loop_task", subloopId: "node_freeze", configured: true, businessGoal: "冻结并验证章节",
    inputScope: { codeAccess: true, writeAccess: true, include: [], exclude: [], allowedCommands: [], blockedPaths: [] },
    resourceScope: { prompts: true, resources: true, rules: true, schemas: true, skills: true, templates: true },
    checklist: [{ id: "freeze", title: "冻结章节", fingerprintInputs: [], evidence: ["report.json"], reusePolicy: "NEVER" }],
    qualityGate: { checks: [], requiredArtifacts: ["report.json"], minConfidence: 0.8 },
  };
  await writeFile(join(cwd, stagePath, "stage.yaml"), JSON.stringify(stage));
  await writeFile(join(cwd, stagePath, "prompts/main.md"), "运行真正的冻结脚本，校验冻结提交。\n");
  await writeFile(join(cwd, stagePath, "rules/freeze.md"), "冻结前必须通过审计。\n");
  await writeFile(join(cwd, "report.json"), "{\"passed\":true}\n");
  const manifest: ProjectLoopManifestV2 = {
    schemaVersion: 2, contractVersion: 2, projectId: "project_1", catalogVersion: `sha256:${"b".repeat(64)}`,
    synchronizedAt: "2026-10-21T12:00:00.000Z", projectBindings: [],
    publishedLoops: [{ loopDefinitionId: "loop_task", spaceId: "space_1", name: "章节链", description: null, scope: "task", origin: "space", readOnly: false, latestPublishedVersionId: "version_1",
      publishedVersions: [{ loopVersionId: "version_1", versionNumber: 1, graph: {
        schemaVersion: 2, limits: { maxStages: 3, maxRepeatCount: 1 }, nodes: [
          { key: "freeze", nodeId: "node_freeze", label: "冻结", type: "agent_action", executionTarget: "local", offlinePolicy: "local_capable", responsibility: "冻结章节", allowedRouteTargets: ["end"] },
          { key: "end", nodeId: "end", label: "结束", type: "end", offlinePolicy: "online_required" },
        ], edges: [{ id: "freeze-end", source: "freeze", target: "end", kind: "normal", outcome: "success" }],
      } }],
    }],
  };
  const entry = { stableId: "node_freeze", parentLoopId: "loop_task", path: stagePath, materialized: true, expectedFiles: group.files.map(({ path }) => path), localContractVersion: 2, platformContractVersion: 2, state: "active" };
  const lock = { schemaVersion: 2, loops: {}, subloops: { freeze: entry }, migrations: {} };
  await mkdir(join(cwd, ".humanthread/structure"), { recursive: true });
  await writeFile(join(cwd, ".humanthread/structure/manifest.json"), JSON.stringify(manifest));
  await writeFile(join(cwd, ".humanthread/structure/lock.json"), JSON.stringify(lock));
  const git = async (...args: string[]) => (await promisify(execFile)("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd })).stdout.trim();
  await git("init", "--initial-branch=task/JT100033"); await git("add", "."); await git("commit", "-m", "stage fixture");
  const checkpoint = { branch: "task/JT100033", commit: await git("rev-parse", "HEAD") };
  return { cwd, manifest, lock, stage, checkpoint, cleanup: () => rm(cwd, { recursive: true, force: true }) };
}

async function execute(cwd: string, output: unknown = undefined, ref = stageRef, duringTurn?: () => Promise<void>, assignmentOverrides: Partial<LinuxWorkerAssignment> = {}, gitEnvironment?: Record<string, string>) {
  const commit = (await promisify(execFile)("git", ["rev-parse", "HEAD"], { cwd })).stdout.trim();
  output ??= { ...result, checkpoint: { branch: "task/JT100033", commit } };
  const assignment: LinuxWorkerAssignment = {
    agentRunId: "agent_run_1", loopRunId: "loop_run_1", loopNodeRunId: "node_run_1", loopNodeAttemptId: "attempt_1", attemptNo: 1, leaseGeneration: 1, acceptedThroughSequence: 0,
    prompt: "处理当前任务", stageRef: ref, stagePackageRequired: true,
    node: { key: "freeze", nodeId: "node_freeze", type: "agent_action" },
    executionSnapshot: { version: 1, workerPoolId: "a".repeat(32), resourcePolicyVersion: `sha256:${"9".repeat(64)}`, repository: { url: "https://git.example.com/project.git", branch: "task/JT100033", branchPolicy: { allowedBranches: ["task/*"] } }, model: { provider: "claude", siteId: "b".repeat(32), endpoint: "https://model.example.com/v1", apiKeyReference: "c".repeat(32), model: "test", reasoningEffort: "high" }, resources: { gpu: false, unityBuild: false }, deliveryPolicy: { requireGitDelivery: false }, grants: [], logPolicy: { redactCredentials: true } },
    executionCredentials: { apiKey: "test-key" },
    ...assignmentOverrides,
  };
  const reportResult = vi.fn().mockResolvedValue(undefined);
  const turns: Array<{ prompt: string; structuredOutputSchema?: unknown }> = [];
  const providerHarness = vi.fn().mockResolvedValue({ start: vi.fn().mockResolvedValue(undefined), runTurn: async function* (input: { prompt: string; structuredOutputSchema?: unknown }) { turns.push(input); await duringTurn?.(); yield { type: "run.completed", result: output }; }, stop: vi.fn().mockResolvedValue(undefined) });
  const runtime = createWorkerRuntime({
    config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: cwd },
    api: { register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "test-session" }), claim: vi.fn().mockResolvedValue({ assignment }), reportEvent: vi.fn(), reportResult, heartbeat: vi.fn() },
    outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() }, prepareWorktree: async () => gitEnvironment ? {cwd,gitEnvironment} : cwd,
    appServer: () => {
      let notify: (event: unknown) => void;
      return { start: async () => {}, stop: async () => {}, subscribe: (listener: typeof notify) => { notify = listener; return () => {}; }, request: async (method: string) => {
        if (method === "turn/start") { setTimeout(() => notify({ method: "turn/completed", params: { turn: { status: "completed", result: output } } }), 0); return { turn: { id: "turn_1" } }; }
        return { thread: { id: "thread_1" } };
      } };
    }, providerHarness,
  } as never);
  await runtime.tick(); await runtime.drain();
  return { result: reportResult.mock.calls[0]?.[1]?.result, turns, providerHarness };
}

describe("Worker pinned Stage Package", () => {
  it("uses the managed Git environment for checkpoint branch and commit validation", async () => {
    const f = await fixture();
    const previousPath = process.env.PATH;
    try {
      const gitPath = (await promisify(execFile)("which", ["git"])).stdout.trim();
      const bin = join(f.cwd, "test-bin");
      const marker = join(f.cwd, "checkpoint-env-seen");
      await mkdir(bin);
      await writeFile(join(bin,"git"), `#!/bin/sh\nif [ "$1" = "-C" ]; then\n  test "$GIT_CONFIG_GLOBAL" = "${f.cwd}/worker-gitconfig" || exit 42\n  touch "${marker}"\nfi\nexec "${gitPath}" "$@"\n`);
      await chmod(join(bin,"git"),0o755);
      await writeFile(join(f.cwd,"worker-gitconfig"),"");
      process.env.PATH = `${bin}:${previousPath}`;
      const run = await execute(f.cwd, undefined, stageRef, undefined, {}, {GIT_CONFIG_GLOBAL:join(f.cwd,"worker-gitconfig")});
      expect(run.result.outcome, JSON.stringify(run.result)).toBe("success");
      await expect((await import("node:fs/promises")).stat(marker)).resolves.toBeDefined();
    } finally { process.env.PATH = previousPath; await f.cleanup(); }
  });
  it("passes the prepared worktree Git configuration to provider and real quality subprocesses", async () => {
    const f = await fixture();
    try {
      const configPath = join(f.cwd, "worker-gitconfig");
      await writeFile(configPath, "[humanthread]\n    trustProbe = prepared-worktree\n");
      await writeFile(join(f.cwd, "gate.mjs"), "import {execFileSync} from 'node:child_process'; import assert from 'node:assert/strict'; assert.equal(execFileSync('git',['config','--global','humanthread.trustProbe'],{encoding:'utf8'}).trim(),'prepared-worktree');");
      const command = "node gate.mjs";
      await writeFile(join(f.cwd, stagePath, "stage.yaml"), JSON.stringify({...f.stage,inputScope:{...f.stage.inputScope,allowedCommands:[command]},qualityGate:{...f.stage.qualityGate,commands:[command]}}));
      const run = await execute(f.cwd, undefined, stageRef, undefined, {}, {GIT_CONFIG_GLOBAL:configPath});
      expect(run.result.outcome).toBe("success");
      expect(run.providerHarness).toHaveBeenCalledWith("claude",expect.objectContaining({environment:expect.objectContaining({GIT_CONFIG_GLOBAL:configPath})}));
    } finally { await f.cleanup(); }
  });
  it("loads the version and stable node package into the provider prompt and schema", async () => {
    const f = await fixture();
    try {
      const run = await execute(f.cwd);
      expect(run.result.outcome).toBe("success");
      expect(run.turns[0]?.prompt).toContain("运行真正的冻结脚本");
      expect(run.turns[0]?.prompt).toContain("冻结前必须通过审计");
      expect(run.turns[0]?.structuredOutputSchema).toMatchObject({ required: expect.arrayContaining(["checkpoint"]) });
    } finally { await f.cleanup(); }
  });

  it("rejects an assignment node from a different stage", async () => {
    const f = await fixture();
    try {
      const run = await execute(f.cwd, undefined, stageRef, undefined, { node: { key: "other", nodeId: "other", type: "agent_action" } });
      expect(run.result.outcome).toBe("failure");
      expect(run.turns).toHaveLength(0);
    } finally { await f.cleanup(); }
  });

  it("rejects a manifest node whose stable ID differs from the subloop", async () => {
    const f = await fixture();
    try {
      f.manifest.publishedLoops[0]!.publishedVersions[0]!.graph.nodes[0]!.nodeId = "other";
      await writeFile(join(f.cwd, ".humanthread/structure/manifest.json"), JSON.stringify(f.manifest));
      const run = await execute(f.cwd, undefined, { ...stageRef, nodeId: "freeze" });
      expect(run.result.outcome).toBe("failure");
      expect(run.turns).toHaveLength(0);
    } finally { await f.cleanup(); }
  });

  it("rechecks artifacts after quality commands run", async () => {
    const f = await fixture();
    try {
      await writeFile(join(f.cwd, stagePath, "stage.yaml"), JSON.stringify({ ...f.stage, inputScope: { ...f.stage.inputScope, allowedCommands: ["rm report.json"] }, qualityGate: { ...f.stage.qualityGate, commands: ["rm report.json"] } }));
      const run = await execute(f.cwd);
      expect(run.result.outcome).toBe("failure");
    } finally { await f.cleanup(); }
  });

  it("rejects a frozen Run snapshot that identifies a different node", async () => {
    const f = await fixture();
    try {
      const snapshot = { schemaVersion: 2, snapshotId: "snapshot_1", graphDigest: `sha256:${"a".repeat(64)}`, rootLoopVersionId: "version_1", loopVersions: [{ loopDefinitionId: "loop_task", loopVersionId: "version_1", scope: "task", graph: { ...f.manifest.publishedLoops[0]!.publishedVersions[0]!.graph, nodes: f.manifest.publishedLoops[0]!.publishedVersions[0]!.graph.nodes.map((node) => node.key === "freeze" ? { ...node, nodeId: "other" } : node) } }], reachableNodeIds: ["other", "end"] };
      const run = await execute(f.cwd, undefined, stageRef, undefined, { runGraphSnapshot: snapshot });
      expect(run.result.outcome).toBe("failure");
      expect(run.turns).toHaveLength(0);
    } finally { await f.cleanup(); }
  });

  it("keeps a Run package pinned across separate Worker executions", async () => {
    const f = await fixture();
    try {
      expect((await execute(f.cwd)).result.outcome).toBe("success");
      await writeFile(join(f.cwd, stagePath, "rules/freeze.md"), "已被替换的契约");
      const run = await execute(f.cwd);
      expect(run.result.outcome).toBe("failure");
      expect(run.turns).toHaveLength(0);
    } finally { await f.cleanup(); }
  });

  it("binds quality command placeholders to verified task context", async () => {
    const f = await fixture();
    try {
      await mkdir(join(f.cwd, "tasks/JT100033"), { recursive: true });
      await writeFile(join(f.cwd, "tasks/JT100033/progress.yaml"), "taskId: JT100033\nchapterRange: CH-001..CH-003\ncurrentChapter: CH-001\n");
      await writeFile(join(f.cwd, "tasks/JT100033/task.md"), "- Short ID: `JT100033`\n- Progress file: `tasks/JT100033/progress.yaml`\n");
      await writeFile(join(f.cwd, "gate.mjs"), "import assert from 'node:assert/strict'; assert.deepEqual(process.argv.slice(2), ['origin', 'JT100033', 'tasks/JT100033/task.md']);");
      const command = "node gate.mjs <primaryRemote> <shortId> <task.md>";
      await writeFile(join(f.cwd, stagePath, "stage.yaml"), JSON.stringify({ ...f.stage, inputScope: { ...f.stage.inputScope, allowedCommands: [command] }, qualityGate: { ...f.stage.qualityGate, commands: [command] } }));
      const executionIdentity = { loopRunId: "loop_run_1", loopVersionId: "version_1", taskId: "task_1", shortId: "JT100033", taskBranch: "task/JT100033", progressPath: "tasks/JT100033/progress.yaml" };
      const run = await execute(f.cwd, undefined, stageRef, undefined, { executionIdentity, inputSnapshot: { ...executionIdentity, TASK_PROGRESS_PATH: executionIdentity.progressPath } });
      expect(run.result.outcome).toBe("success");
    } finally { await f.cleanup(); }
  });

  it("accepts one final fenced JSON result from a text-only Provider", async () => {
    const f = await fixture();
    try { expect((await execute(f.cwd, "冻结结束。\n```json\n" + JSON.stringify({ ...result, checkpoint: f.checkpoint }) + "\n```" )).result.outcome).toBe("success"); }
    finally { await f.cleanup(); }
  });

  it.each([
    ["working/current/JT100033/chapter-001-confirmation.yaml", "success"],
    ["working/current/OTHER100001/chapter-001-confirmation.yaml", "failure"],
    ["working/current/JT100033/chapter-002-confirmation.yaml", "failure"],
  ])("校验章节路径变量只绑定当前任务和章节：%s", async (confirmationPath, outcome) => {
    const f = await fixture();
    try {
      const progressPath = "tasks/JT100033/progress.yaml";
      const planPath = "working/current/JT100033/chapter-001-plan.yaml";
      for (const path of [progressPath, planPath, confirmationPath]) await mkdir(dirname(join(f.cwd, path)), { recursive: true });
      await writeFile(join(f.cwd, progressPath), "taskId: JT100033\ncurrentChapter: CH-001\nartifactPathTemplates:\n  CHAPTER_PLAN_PATH: working/current/${TASK_SHORT_ID}/chapter-${CHAPTER_NUMBER}-plan.yaml\n  CHAPTER_CONFIRMATION_PATH: working/current/${TASK_SHORT_ID}/chapter-${CHAPTER_NUMBER}-confirmation.yaml\n");
      await writeFile(join(f.cwd, planPath), "taskId: JT100033\nchapterId: CH-001\n");
      await writeFile(join(f.cwd, confirmationPath), "taskId: JT100033\nchapterId: CH-001\nstatus: confirmed\n");
      await writeFile(join(f.cwd, "gate.mjs"), "import assert from 'node:assert/strict'; import {readFileSync} from 'node:fs'; assert.deepEqual(process.argv.slice(2), ['working/current/JT100033/chapter-001-plan.yaml', 'working/current/JT100033/chapter-001-confirmation.yaml']); assert.equal(process.env.CHAPTER_PLAN_PATH, process.argv[2]); assert.equal(process.env.CHAPTER_CONFIRMATION_PATH, process.argv[3]); assert.match(readFileSync(process.argv[3], 'utf8'), /status: confirmed/);");
      const command = "node gate.mjs ${CHAPTER_PLAN_PATH} ${CHAPTER_CONFIRMATION_PATH}";
      await writeFile(join(f.cwd, stagePath, "stage.yaml"), JSON.stringify({ ...f.stage, checklist: [], inputScope: { ...f.stage.inputScope, allowedCommands: [command] }, qualityGate: { checks: [], commands: [command], requiredArtifacts: ["${CHAPTER_CONFIRMATION_PATH}", "${CHAPTER_PLAN_PATH}"], minConfidence: 0.8 } }));
      const executionIdentity = { loopRunId: "loop_run_1", loopVersionId: "version_1", taskId: "task_1", shortId: "JT100033", taskBranch: "task/JT100033", progressPath };
      const run = await execute(f.cwd, { ...result, checkpoint: f.checkpoint, artifacts: [planPath, confirmationPath] }, stageRef, undefined, { executionIdentity, inputSnapshot: { ...executionIdentity, TASK_PROGRESS_PATH: progressPath } });
      expect(run.result.outcome).toBe(outcome);
      if (outcome === "failure") expect(run.result.failure.code).toBe("stage_artifact_missing");
    } finally { await f.cleanup(); }
  });

  it("未绑定的整路径变量不得用唯一无关文件冒充", async () => {
    const f = await fixture();
    try {
      await writeFile(join(f.cwd, stagePath, "stage.yaml"), JSON.stringify({ ...f.stage, checklist: [], qualityGate: { checks: [], requiredArtifacts: ["${UNDEFINED_PATH}"], minConfidence: 0.8 } }));
      const run = await execute(f.cwd);
      expect(run.result.outcome).toBe("failure");
      expect(run.result.failure.code).toBe("stage_artifact_ambiguous");
    } finally { await f.cleanup(); }
  });

  it("章节路径由项目显式声明，支持自定义目录和真实门禁进程", async () => {
    const f = await fixture();
    try {
      const progressPath = "tasks/JT100033/progress.yaml";
      await mkdir(join(f.cwd, "tasks/JT100033"), { recursive: true });
      await writeFile(join(f.cwd, progressPath), "taskId: JT100033\ncurrentChapter: CH-001\nartifactPathTemplates:\n  CHAPTER_PLAN_PATH: assets/${TASK_SHORT_ID}/${CHAPTER_ID}/plan.yaml\n  CHAPTER_CONFIRMATION_PATH: assets/${TASK_SHORT_ID}/${CHAPTER_ID}/confirm.yaml\n");
      await mkdir(join(f.cwd, "assets/JT100033/CH-001"), { recursive: true });
      await writeFile(join(f.cwd, "assets/JT100033/CH-001/plan.yaml"), "{}");
      await writeFile(join(f.cwd, "assets/JT100033/CH-001/confirm.yaml"), "{}");
      await writeFile(join(f.cwd, "gate.mjs"), "import assert from 'node:assert/strict'; assert.deepEqual(process.argv.slice(2), ['assets/JT100033/CH-001/plan.yaml', 'assets/JT100033/CH-001/confirm.yaml']);");
      const command = "node gate.mjs ${CHAPTER_PLAN_PATH} ${CHAPTER_CONFIRMATION_PATH}";
      await writeFile(join(f.cwd, stagePath, "stage.yaml"), JSON.stringify({ ...f.stage, checklist: [], inputScope: { ...f.stage.inputScope, allowedCommands: [command] }, qualityGate: { checks: [], commands: [command], requiredArtifacts: ["${CHAPTER_PLAN_PATH}", "${CHAPTER_CONFIRMATION_PATH}"], minConfidence: 0.8 } }));
      const executionIdentity = { loopRunId: "loop_run_1", loopVersionId: "version_1", taskId: "task_1", shortId: "JT100033", taskBranch: "task/JT100033", progressPath };
      const run = await execute(f.cwd, { ...result, checkpoint: f.checkpoint, artifacts: ["assets/JT100033/CH-001/plan.yaml", "assets/JT100033/CH-001/confirm.yaml"] }, stageRef, undefined, { executionIdentity, inputSnapshot: { ...executionIdentity, TASK_PROGRESS_PATH: progressPath } });
      expect(run.result.outcome).toBe("success");
    } finally { await f.cleanup(); }
  });

  it.each(["/tmp/${TASK_SHORT_ID}/${CHAPTER_ID}", "../${TASK_SHORT_ID}/${CHAPTER_ID}", "assets/${TASK_SHORT_ID}/${CHAPTER_ID};touch-pwn", "assets/${TASK_SHORT_ID}/${UNBOUND}"])("拒绝不安全或未解析的项目路径模板 %s", async (template) => {
    const f = await fixture();
    try {
      const progressPath = "tasks/JT100033/progress.yaml";
      await mkdir(join(f.cwd, "tasks/JT100033"), { recursive: true });
      await writeFile(join(f.cwd, progressPath), JSON.stringify({ taskId: "JT100033", currentChapter: "CH-001", artifactPathTemplates: { CHAPTER_CONFIRMATION_PATH: template } }));
      const executionIdentity = { loopRunId: "loop_run_1", loopVersionId: "version_1", taskId: "task_1", shortId: "JT100033", taskBranch: "task/JT100033", progressPath };
      const run = await execute(f.cwd, undefined, stageRef, undefined, { executionIdentity, inputSnapshot: { ...executionIdentity, TASK_PROGRESS_PATH: progressPath } });
      expect(run.result.failure.code).toBe("worker_progress_invalid");
      expect(run.turns).toHaveLength(0);
    } finally { await f.cleanup(); }
  });

  it("普通开发项目没有章节字段也能绑定构建产物并运行门禁", async () => {
    const f = await fixture();
    try {
      const progressPath = "tasks/JT100033/progress.yaml";
      await mkdir(join(f.cwd, "tasks/JT100033"), { recursive: true });
      await writeFile(join(f.cwd, progressPath), "taskId: JT100033\nartifactPathTemplates:\n  BUILD_REPORT_PATH: report.json\n");
      const command = "node -e 'require(\"node:assert/strict\").equal(process.env.BUILD_REPORT_PATH,\"report.json\"); require(\"node:assert/strict\").equal(process.env.CHAPTER_ID,undefined)'";
      await writeFile(join(f.cwd, stagePath, "stage.yaml"), JSON.stringify({ ...f.stage, checklist: [], inputScope: { ...f.stage.inputScope, allowedCommands: [command] }, qualityGate: { checks: [], commands: [command], requiredArtifacts: ["${BUILD_REPORT_PATH}"], minConfidence: 0.8 } }));
      const executionIdentity = { loopRunId: "loop_run_1", loopVersionId: "version_1", taskId: "task_1", shortId: "JT100033", taskBranch: "task/JT100033", progressPath };
      const run = await execute(f.cwd, undefined, stageRef, undefined, { executionIdentity, inputSnapshot: { ...executionIdentity, TASK_PROGRESS_PATH: progressPath } });
      expect(run.result.outcome).toBe("success");
    } finally { await f.cleanup(); }
  });

  it.each([false, true])("项目路径绑定拒绝越界符号链接（dangling=%s）", async (dangling) => {
    const f = await fixture();
    const outside = await mkdtemp(join(tmpdir(), "ht-outside-artifact-"));
    try {
      await symlink(dangling ? join(outside, "missing") : outside, join(f.cwd, "escape"));
      const progressPath = "tasks/JT100033/progress.yaml";
      await mkdir(join(f.cwd, "tasks/JT100033"), { recursive: true });
      await writeFile(join(f.cwd, progressPath), "taskId: JT100033\nartifactPathTemplates:\n  BUILD_REPORT_PATH: escape/new/report.json\n");
      const executionIdentity = { loopRunId: "loop_run_1", loopVersionId: "version_1", taskId: "task_1", shortId: "JT100033", taskBranch: "task/JT100033", progressPath };
      const run = await execute(f.cwd, undefined, stageRef, undefined, { executionIdentity, inputSnapshot: { ...executionIdentity, TASK_PROGRESS_PATH: progressPath } });
      expect(run.result.outcome).toBe("failure");
      expect(run.result.failure.code).toBe("worker_progress_invalid");
      expect(run.turns).toHaveLength(0);
    } finally { await f.cleanup(); await rm(outside, { recursive: true, force: true }); }
  });

  it("未声明产物绑定的开发项目保留原有自定义环境目录", async () => {
    const f = await fixture();
    try {
      const command = "node -e 'require(\"node:assert/strict\").equal(process.env.BUILD_REPORT_PATH,\"report.json\")'";
      await writeFile(join(f.cwd, stagePath, "stage.yaml"), JSON.stringify({ ...f.stage, checklist: [], inputScope: { ...f.stage.inputScope, allowedCommands: [command] }, qualityGate: { checks: [], commands: [command], requiredArtifacts: ["${BUILD_REPORT_PATH}"], minConfidence: 0.8 } }));
      const run = await execute(f.cwd, undefined, stageRef, undefined, { executionCredentials: { apiKey: "test-key", environment: { BUILD_REPORT_PATH: "report.json" } } });
      expect(run.result.outcome).toBe("success");
    } finally { await f.cleanup(); }
  });

  it("Codex阶段门禁子进程使用同一次分配的模型配置，无需另行部署配置", async () => {
    const f = await fixture();
    try {
      const command = "node -e 'const a=require(\"node:assert/strict\");a.equal(process.env.OPENAI_BASE_URL,\"https://model.example.com/v1\");a.equal(process.env.OPENAI_API_KEY,\"test-key\");a.equal(process.env.CODEX_MODEL,\"test\")'";
      await writeFile(join(f.cwd, stagePath, "stage.yaml"), JSON.stringify({ ...f.stage, inputScope: { ...f.stage.inputScope, allowedCommands: [command] }, qualityGate: { ...f.stage.qualityGate, commands: [command] } }));
      const base: LinuxWorkerAssignment["executionSnapshot"] = { version: 1, workerPoolId: "a".repeat(32), resourcePolicyVersion: `sha256:${"9".repeat(64)}`, repository: { url: "https://git.example.com/project.git", branch: "task/JT100033", branchPolicy: { allowedBranches: ["task/*"] } }, model: { provider: "codex", siteId: "b".repeat(32), endpoint: "https://model.example.com/v1", apiKeyReference: "c".repeat(32), model: "test", reasoningEffort: "high" }, resources: { gpu: false, unityBuild: false }, deliveryPolicy: { requireGitDelivery: false }, grants: [], logPolicy: { redactCredentials: true } };
      const run = await execute(f.cwd, undefined, stageRef, undefined, { executionSnapshot: base });
      expect(run.result.outcome).toBe("success");
      expect(JSON.stringify(run.result)).not.toContain("test-key");
    } finally { await f.cleanup(); }
  });

  it("rejects a different stable subloop even if its files have matching identities", async () => {
    const f = await fixture();
    try { expect((await execute(f.cwd, result, { ...stageRef, subloopId: "other_stage" })).result.outcome).toBe("failure"); }
    finally { await f.cleanup(); }
  });

  it("blocks conflicting platform runtime identity before provider execution", async () => {
    const f = await fixture();
    try {
      const executionIdentity = { loopRunId: "stale_run", loopVersionId: "version_1", taskId: "task_1", shortId: "JT100033", taskBranch: "task/JT100033", progressPath: "tasks/JT100033/progress.yaml" };
      const run = await execute(f.cwd, result, stageRef, undefined, { executionIdentity, inputSnapshot: { ...executionIdentity, TASK_PROGRESS_PATH: executionIdentity.progressPath } });
      expect(run.result.failure.code).toBe("worker_execution_identity_invalid");
      expect(run.providerHarness).not.toHaveBeenCalled();
    } finally { await f.cleanup(); }
  });

  it("passes opaque continuation context to project commands", async () => {
    const f = await fixture();
    try {
      await mkdir(join(f.cwd, "tasks/JT100033"), { recursive: true });
      await writeFile(join(f.cwd, "tasks/JT100033/progress.yaml"), "taskId: JT100033\ncurrentChapter: CH-002\n");
      const marker = { rootRunId: "root", runNumber: 2, expectedCursor: "CH-002", completedItems: 1, totalItems: 3, visitedCursors: ["CH-001"] };
      await writeFile(join(f.cwd, "guard.mjs"), "import assert from 'node:assert/strict'; assert.equal(JSON.parse(process.env.HUMANTHREAD_RUN_CONTINUATION).expectedCursor,'CH-002');");
      const command = "node guard.mjs";
      await writeFile(join(f.cwd, stagePath, "stage.yaml"), JSON.stringify({ ...f.stage, inputScope: { ...f.stage.inputScope, allowedCommands: [command] }, qualityGate: { ...f.stage.qualityGate, commands: [command] } }));
      const executionIdentity = { loopRunId: "loop_run_1", loopVersionId: "version_1", taskId: "task_1", shortId: "JT100033", taskBranch: "task/JT100033", progressPath: "tasks/JT100033/progress.yaml" };
      const run = await execute(f.cwd, { ...result, checkpoint: f.checkpoint }, stageRef, undefined, { executionIdentity, inputSnapshot: { ...executionIdentity, TASK_PROGRESS_PATH: executionIdentity.progressPath, _loopContinuation: marker } });
      expect(run.result.outcome, JSON.stringify(run.result)).toBe("success");
    } finally { await f.cleanup(); }
  });

  it("resolves chapter artifact templates against authoritative progress and Stage output", async () => {
    const f = await fixture();
    try {
      await mkdir(join(f.cwd, "tasks/JT100033"), { recursive: true });
      await writeFile(join(f.cwd, "tasks/JT100033/progress.yaml"), "taskId: JT100033\nchapterRange: CH-001..CH-003\ncurrentChapter: CH-001\n");
      await mkdir(join(f.cwd, "reports"));
      await writeFile(join(f.cwd, "reports/CH-001.json"), "{}");
      await writeFile(join(f.cwd, stagePath, "stage.yaml"), JSON.stringify({ ...f.stage, checklist: [], qualityGate: { checks: [], requiredArtifacts: ["reports/${CHAPTER_ID}.json", "${TASK_PROGRESS_PATH}"], minConfidence: 0.8 } }));
      const executionIdentity = { loopRunId: "loop_run_1", loopVersionId: "version_1", taskId: "task_1", shortId: "JT100033", taskBranch: "task/JT100033", progressPath: "tasks/JT100033/progress.yaml" };
      const run = await execute(f.cwd, { ...result, checkpoint: f.checkpoint, artifacts: ["reports/CH-001.json", executionIdentity.progressPath] }, stageRef, undefined, { executionIdentity, inputSnapshot: { ...executionIdentity, TASK_PROGRESS_PATH: executionIdentity.progressPath } });
      expect(run.result.outcome).toBe("success");
    } finally { await f.cleanup(); }
  });

  it.each([
    ["CH-001", "success"],
    ["CH-002", "failure"],
  ])("binds angle chapter placeholders to progress instead of accepting a report for %s", async (reportChapter, outcome) => {
    const f = await fixture();
    try {
      await mkdir(join(f.cwd, "tasks/JT100033"), { recursive: true });
      const progressPath = "tasks/JT100033/progress.yaml";
      await writeFile(join(f.cwd, progressPath), "taskId: JT100033\ncurrentChapter: CH-001\n");
      await mkdir(join(f.cwd, "reports"));
      const reportPath = `reports/JT100033-${reportChapter}.json`;
      await writeFile(join(f.cwd, reportPath), "{}");
      await writeFile(join(f.cwd, stagePath, "stage.yaml"), JSON.stringify({ ...f.stage, checklist: [], qualityGate: { checks: [], requiredArtifacts: ["reports/<task-shortId>-<chapterId>.json"], minConfidence: 0.8 } }));
      const executionIdentity = { loopRunId: "loop_run_1", loopVersionId: "version_1", taskId: "task_1", shortId: "JT100033", taskBranch: "task/JT100033", progressPath };
      const run = await execute(f.cwd, { ...result, checkpoint: f.checkpoint, artifacts: [reportPath] }, stageRef, undefined, { executionIdentity, inputSnapshot: { ...executionIdentity, TASK_PROGRESS_PATH: progressPath } });
      expect(run.result.outcome).toBe(outcome);
      if (outcome === "failure") expect(run.result.failure.code).toBe("stage_artifact_missing");
    } finally { await f.cleanup(); }
  });

  it("rejects progress identity corrupted by the Agent before handoff", async () => {
    const f = await fixture();
    try {
      await mkdir(join(f.cwd, "tasks/JT100033"), { recursive: true });
      const progressPath = "tasks/JT100033/progress.yaml";
      await writeFile(join(f.cwd, progressPath), "taskId: JT100033\ncurrentChapter: CH-001\n");
      const executionIdentity = { loopRunId: "loop_run_1", loopVersionId: "version_1", taskId: "task_1", shortId: "JT100033", taskBranch: "task/JT100033", progressPath };
      const run = await execute(f.cwd, undefined, stageRef, () => writeFile(join(f.cwd, progressPath), "taskId: OTHER\ncurrentChapter: CH-001\n"), { executionIdentity, inputSnapshot: { ...executionIdentity, TASK_PROGRESS_PATH: progressPath } });
      expect(run.result.outcome).toBe("failure");
    } finally { await f.cleanup(); }
  });

  it.each(["direct", "output", "appServer", "provider"])("交付重试沿用上游节点的工作项身份（%s），不被已经推进的批次游标切到下一章", async (envelope) => {
    const f = await fixture();
    try {
      const progressPath = "tasks/JT100033/progress.yaml";
      await mkdir(join(f.cwd, "tasks/JT100033"), { recursive: true });
      await writeFile(join(f.cwd, progressPath), "taskId: JT100033\ncurrentChapter: CH-002\n");
      await mkdir(join(f.cwd, "reports"));
      await writeFile(join(f.cwd, "reports/CH-001.json"), "{}");
      await writeFile(join(f.cwd, stagePath, "stage.yaml"), JSON.stringify({ ...f.stage, checklist: [], qualityGate: { checks: [], requiredArtifacts: ["reports/${CHAPTER_ID}.json"], minConfidence: 0.8 } }));
      const executionIdentity = { loopRunId: "loop_run_1", loopVersionId: "version_1", taskId: "task_1", shortId: "JT100033", taskBranch: "task/JT100033", progressPath };
      const upstream = { ...result, checkpoint: f.checkpoint, chapterId: "CH-001" };
      const inputSnapshot = { ...(envelope === "direct" ? upstream : { delivery: { required: false, evidence: null }, [envelope]: upstream }), ...executionIdentity, TASK_PROGRESS_PATH: progressPath };
      const run = await execute(f.cwd, { ...result, checkpoint: f.checkpoint, artifacts: ["reports/CH-001.json"] }, stageRef, undefined, { executionIdentity, inputSnapshot });
      expect(run.result.outcome, JSON.stringify(run.result)).toBe("success");
      expect(run.providerHarness).toHaveBeenCalledWith("claude", expect.objectContaining({ environment: expect.objectContaining({ CHAPTER_ID: "CH-001", CHAPTER_NUMBER: "001" }) }));
    } finally { await f.cleanup(); }
  });

  it("普通Git配置不得污染业务输出，真实凭据仍在结果中脱敏", async () => {
    const f = await fixture();
    try {
      const run = await execute(f.cwd, { ...result, checkpoint: f.checkpoint, summary: "JT100033 的 CH-001 已冻结；test-key git-secret-fixture project-secret-fixture" }, stageRef, undefined,
        { executionCredentials: { apiKey: "test-key", environment: { PROJECT_API_TOKEN: "project-secret-fixture" } } },
        { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(f.cwd, "gitconfig"), HT_GIT_USERNAME: "fixture-user", HT_GIT_SECRET: "git-secret-fixture" });
      expect(run.result.outcome, JSON.stringify(run.result)).toBe("success");
      expect(run.result.output.provider.checkpoint).toEqual(f.checkpoint);
      expect(run.result.output.provider.summary).toBe("JT100033 的 CH-001 已冻结；[redacted] [redacted] [redacted]");
    } finally { await f.cleanup(); }
  });

  it("进度YAML重复键明确报告格式错误，不能误报成任务身份不匹配", async () => {
    const f = await fixture();
    try {
      const progressPath = "tasks/JT100033/progress.yaml";
      await mkdir(join(f.cwd, "tasks/JT100033"), { recursive: true });
      await writeFile(join(f.cwd, progressPath), "taskId: JT100033\ncurrentChapter: CH-002\ncompletedChapters: []\ncompletedChapters:\n  - chapterId: CH-001\n");
      const executionIdentity = { loopRunId: "loop_run_1", loopVersionId: "version_1", taskId: "task_1", shortId: "JT100033", taskBranch: "task/JT100033", progressPath };
      const run = await execute(f.cwd, undefined, stageRef, undefined, { executionIdentity, inputSnapshot: { ...executionIdentity, TASK_PROGRESS_PATH: progressPath } });
      expect(run.result.outcome).toBe("failure");
      expect(run.result.failure.code).toBe("worker_progress_invalid");
      expect(run.result.failure.summary).toContain("YAML 格式无效");
      expect(run.turns).toHaveLength(0);
    } finally { await f.cleanup(); }
  });

  it.each([{ taskId: "OTHER100001", loopRunId: "loop_run_1" }, { taskId: "JT100033", loopRunId: "other_run" }])("拒绝其他任务或运行的上游工作项身份 %j", async (identity) => {
    const f = await fixture();
    try {
      const progressPath = "tasks/JT100033/progress.yaml";
      await mkdir(join(f.cwd, "tasks/JT100033"), { recursive: true });
      await writeFile(join(f.cwd, progressPath), "taskId: JT100033\ncurrentChapter: CH-002\n");
      const executionIdentity = { loopRunId: "loop_run_1", loopVersionId: "version_1", taskId: "task_1", shortId: "JT100033", taskBranch: "task/JT100033", progressPath };
      const run = await execute(f.cwd, undefined, stageRef, undefined, { executionIdentity, inputSnapshot: { ...executionIdentity, TASK_PROGRESS_PATH: progressPath, ...identity, chapterId: "CH-001" } });
      expect(run.result.outcome).toBe("failure");
      expect(run.result.failure.code).toBe("worker_execution_identity_invalid");
      expect(run.turns).toHaveLength(0);
    } finally { await f.cleanup(); }
  });

  it("rejects a SUCCESS checkpoint that names another task branch", async () => {
    const f = await fixture();
    try {
      const run = await execute(f.cwd, { ...result, checkpoint: { ...result.checkpoint, branch: "task/OTHER100001" } });
      expect(run.result.outcome).toBe("failure");
    } finally { await f.cleanup(); }
  });

  it.each(["commit", "null"])("rejects completion on the wrong branch with %s checkpoint", async (checkpoint) => {
    const f = await fixture();
    try {
      const run = await execute(f.cwd, { ...result, checkpoint: checkpoint === "null" ? null : f.checkpoint }, stageRef, async () => { await promisify(execFile)("git", ["checkout", "-b", "wrong-branch"], { cwd: f.cwd }); });
      expect(run.result.outcome).toBe("failure");
    } finally { await f.cleanup(); }
  });

  it("rejects a correctly formatted checkpoint that does not exist in Git", async () => {
    const f = await fixture();
    try { expect((await execute(f.cwd, result)).result.outcome).toBe("failure"); }
    finally { await f.cleanup(); }
  });

  it("runs declared quality commands and rejects their nonzero exit", async () => {
    const f = await fixture();
    try {
      await writeFile(join(f.cwd, "gate.mjs"), "process.exit(1);\n");
      await writeFile(join(f.cwd, stagePath, "stage.yaml"), JSON.stringify({ ...f.stage, inputScope: { ...f.stage.inputScope, allowedCommands: ["node gate.mjs"] }, qualityGate: { ...f.stage.qualityGate, commands: ["node gate.mjs"] } }));
      const run = await execute(f.cwd);
      expect(run.result.outcome).toBe("failure");
      expect(run.result.failure.code).toBe("stage_quality_gate_failed");
    } finally { await f.cleanup(); }
  });

  it.each(["version", "node", "duplicate", "prompt"])("blocks invalid %s package before provider execution", async (issue) => {
    const f = await fixture();
    try {
      const ref = { ...stageRef };
      if (issue === "version") ref.loopVersionId = "unknown_version";
      if (issue === "node") ref.nodeId = "unknown_node";
      if (issue === "duplicate") await writeFile(join(f.cwd, ".humanthread/structure/lock.json"), JSON.stringify({ ...f.lock, subloops: { ...f.lock.subloops, duplicate: f.lock.subloops.freeze } }));
      if (issue === "prompt") await rm(join(f.cwd, stagePath, "prompts/main.md"));
      const run = await execute(f.cwd, result, ref);
      expect(run.result.outcome).toBe("failure");
      expect(run.providerHarness).not.toHaveBeenCalled();
    } finally { await f.cleanup(); }
  });

  it.each([
    { ...result, checkpoint: { branch: "task/JT100033", commit: "fake" } },
    { ...result, confidence: 0.2 },
    { ...result, artifacts: [], evidence: [] },
  ])("rejects an incomplete SUCCESS result %#", async (output) => {
    const f = await fixture();
    try { expect((await execute(f.cwd, output)).result.outcome).toBe("failure"); }
    finally { await f.cleanup(); }
  });

  it("rejects declared required artifacts that do not exist", async () => {
    const f = await fixture();
    try {
      await rm(join(f.cwd, "report.json"));
      expect((await execute(f.cwd)).result.outcome).toBe("failure");
    } finally { await f.cleanup(); }
  });

  it("rejects a stage that changes its own execution package during the turn", async () => {
    const f = await fixture();
    try {
      const run = await execute(f.cwd, { ...result, checkpoint: f.checkpoint }, stageRef, () => writeFile(join(f.cwd, stagePath, "rules/freeze.md"), "放宽审计要求"));
      expect(run.result.outcome).toBe("failure");
    } finally { await f.cleanup(); }
  });
});
