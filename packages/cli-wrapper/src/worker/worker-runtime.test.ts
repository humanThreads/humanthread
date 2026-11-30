import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";
import { packPluginPackage } from "@humanthread/plugin-sdk";

import {
  createWorkerProcessEpoch,
  createWorkerRuntime,
  writeAssignmentAttachments,
  parseWorkerExecutionSnapshot,
  resolveCodexExecutable,
  type LinuxWorkerAssignment,
} from "./worker-runtime";
import { removePluginPackage } from "./plugin-runtime";
import type { WorkerWorktreePhaseEvent } from "./worker-worktree";

const assignment: LinuxWorkerAssignment = {
  agentRunId: "agent_run_1",
  loopRunId: "loop_run_1",
  loopNodeRunId: "loop_node_run_1",
  loopNodeAttemptId: "loop_attempt_1",
  attemptNo: 1,
  leaseGeneration: 2,
  acceptedThroughSequence: 0,
  prompt: "Implement the assigned change",
  executionSnapshot: {
    version: 1,
    workerPoolId: "a".repeat(32),
    resourcePolicyVersion: `sha256:${"9".repeat(64)}`,
    repository: {
      url: "https://git.example.com/acme/project.git",
      branch: "task/2026-HUMANTHR1",
      branchPolicy: { allowedBranches: ["task/*"] },
    },
  model: {
      provider: "codex",
      siteId: "b".repeat(32),
      endpoint: "https://configured.example.com/v1",
      apiKeyReference: "c".repeat(32),
      model: "configured-model",
    reasoningEffort: "high",
  },
  resources: { gpu: true, unityBuild: true },
  deliveryPolicy: { requireGitDelivery: true },
  grants: [],
    logPolicy: { redactCredentials: true },
  },
  executionCredentials: { apiKey: "configured-key" },
};

const deliveredWorktree = {
  cwd: "/state/worktrees/agent_run_1",
  inspectDelivery: vi.fn().mockResolvedValue({
    branch: "task/2026-HUMANTHR1",
    baseCommit: "b".repeat(40),
    headCommit: "a".repeat(40),
    remoteHeadCommit: "a".repeat(40),
    commits: [{ sha: "a".repeat(40), subject: "Implement task" }],
    changedFiles: ["apps/web/src/app/page.tsx"],
    clean: true,
  }),
};

const healthyPluginIsolation = [{
  engine: "linux_netns" as const,
  network: "none" as const,
  healthy: true,
}];

function healthyPluginCapabilities(plugin: {
  packageId: string;
  version: string;
  digest: string;
  nodeType: string;
}) {
  return [{
    packageId: plugin.packageId,
    version: plugin.version,
    digest: plugin.digest,
    nodeType: plugin.nodeType,
    protocolVersion: 1 as const,
    isolation: healthyPluginIsolation,
    healthy: true,
  }];
}

function cloneAssignment(
  provider: "codex" | "deepseek" | "claude",
): LinuxWorkerAssignment {
  const model = assignment.executionSnapshot.model;
  if (!model) throw new Error("Test assignment requires a model snapshot");
  return {
    ...assignment,
    executionSnapshot: {
      ...assignment.executionSnapshot,
      model: { ...model, provider },
    },
  };
}

async function packageVideoTrimExample(root: string) {
  const source = fileURLToPath(new URL("../../../../examples/plugins/video-trim", import.meta.url));
  const packageRoot = join(root, "video-trim-source");
  const archivePath = join(root, "video-trim.htplugin");
  await cp(source, packageRoot, { recursive: true });
  await mkdir(join(packageRoot, "dist"), { recursive: true });
  await cp(join(packageRoot, "src/index.js"), join(packageRoot, "dist/index.js"));
  const packed = await packPluginPackage({ directory: packageRoot, output: archivePath });
  const node = packed.manifest.nodes[0];
  if (!node) throw new Error("Video trim example has no node");
  return {
    archive: new Uint8Array(await readFile(archivePath)),
    digest: packed.digest,
    archiveSha256: packed.archive.sha256.slice("sha256:".length),
    entry: packed.manifest.runtime.entry,
    nodeType: node.nodeType,
    permissions: node.permissions,
    version: packed.manifest.version,
  };
}

function pluginAssignmentFor(packed: Awaited<ReturnType<typeof packageVideoTrimExample>>): LinuxWorkerAssignment {
  return {
    ...assignment,
    prompt: "",
    inputSnapshot: { asset: "asset_1", durationMs: 5_000 },
    node: { config: { startMs: 1_000, endMs: 4_000 } },
    executionSnapshot: {
      version: 1,
      workerPoolId: "a".repeat(32),
      resourcePolicyVersion: `sha256:${"9".repeat(64)}`,
      plugin: {
        installationId: "d".repeat(32),
        installationVersionId: "e".repeat(32),
        packageVersionId: "f".repeat(32),
        packageId: "io.humanthread.examples.video-trim",
        version: packed.version,
        digest: packed.digest,
        publisherId: "humanthread",
        nodeType: packed.nodeType,
        entry: packed.entry,
        permissions: packed.permissions,
        credentialScopes: [],
        projectGrantId: "b".repeat(32),
        networkPolicy: "none" as const,
        package: {
          objectKey: `plugin-packages/${"d".repeat(32)}.htplugin`,
          sizeBytes: packed.archive.byteLength,
          archiveSha256: packed.archiveSha256,
          provider: "s3",
          scanStatus: "passed",
          expiresAt: "2099-08-24T08:01:00.000Z",
        },
      },
      resources: { gpu: false, unityBuild: false },
      deliveryPolicy: { requireGitDelivery: false },
      grants: [],
      logPolicy: { redactCredentials: true },
    },
    executionCredentials: { apiKey: "" },
  };
}

/**
 * Execution-phase events are persisted alongside lifecycle events so the Loop
 * page can rebuild its phase summary after reload. Assertions about lifecycle
 * ordering filter them out instead of pinning the whole interleaved stream.
 */
function lifecycleEventTypes(reportEvent: { mock: { calls: unknown[][] } }): string[] {
  return reportEvent.mock.calls
    .map((call) => (call[1] as { eventType: string }).eventType)
    .filter((eventType) => eventType !== "loop.node.execution_phase_changed");
}

describe("Linux Worker runtime", () => {
  it.each([
    ["agent with repository", true, false],
    ["plugin with repository", true, true],
    ["plugin without repository", false, true],
  ] as const)("parses %s", (_label, withRepository, withPlugin) => {
    const { repository, ...withoutRepository } = assignment.executionSnapshot;
    const plugin = {
      installationId: "d".repeat(32),
      installationVersionId: "e".repeat(32),
      packageVersionId: "f".repeat(32),
      packageId: "io.humanthread.examples.video-trim",
      version: "0.1.0",
      digest: `sha256:${"a".repeat(64)}`,
      publisherId: "humanthread",
      nodeType: "io.humanthread.examples.video.trim@1",
      entry: "dist/index.js",
      permissions: [],
      credentialScopes: [],
      projectGrantId: "b".repeat(32),
      networkPolicy: "none",
      package: {
        objectKey: `plugin-packages/${"d".repeat(32)}.htplugin`,
        sizeBytes: 4096,
        archiveSha256: "c".repeat(64),
        provider: "s3",
        scanStatus: "passed",
        expiresAt: "2099-08-24T08:01:00.000Z",
      },
    };
    const parsed = parseWorkerExecutionSnapshot({
      ...withoutRepository,
      model: withPlugin ? undefined : assignment.executionSnapshot.model,
      ...(withRepository ? { repository } : {}),
      ...(withPlugin ? {
        plugin,
        deliveryPolicy: { requireGitDelivery: false },
      } : {}),
    });

    expect(parsed).not.toBeNull();
  });

  it("parses a plugin-only execution snapshot without a repository", () => {
    const parsed = parseWorkerExecutionSnapshot({
      version: 1,
      workerPoolId: "a".repeat(32),
      resourcePolicyVersion: `sha256:${"9".repeat(64)}`,
      plugin: {
        installationId: "d".repeat(32),
        installationVersionId: "e".repeat(32),
        packageVersionId: "f".repeat(32),
        packageId: "io.humanthread.examples.video-trim",
        version: "0.1.0",
        digest: `sha256:${"a".repeat(64)}`,
        publisherId: "humanthread",
        nodeType: "io.humanthread.examples.video.trim@1",
        entry: "dist/index.js",
        permissions: [],
        credentialScopes: [],
        projectGrantId: "b".repeat(32),
        networkPolicy: "none",
        package: {
          objectKey: `plugin-packages/${"d".repeat(32)}.htplugin`,
          sizeBytes: 4096,
          archiveSha256: "c".repeat(64),
          provider: "s3",
          scanStatus: "passed",
          expiresAt: "2099-08-24T08:01:00.000Z",
        },
      },
      resources: { gpu: false, unityBuild: false },
      deliveryPolicy: { requireGitDelivery: false },
      grants: [],
      logPolicy: { redactCredentials: true },
    });

    expect(parsed?.plugin?.nodeType).toBe("io.humanthread.examples.video.trim@1");
    expect(parsed).not.toHaveProperty("repository");
  });

  it("preserves the frozen plugin credential scopes in a parsed execution snapshot", () => {
    const parsed = parseWorkerExecutionSnapshot({
      version: 1,
      workerPoolId: "a".repeat(32),
      resourcePolicyVersion: `sha256:${"9".repeat(64)}`,
      plugin: {
        installationId: "d".repeat(32),
        installationVersionId: "e".repeat(32),
        packageVersionId: "f".repeat(32),
        packageId: "io.humanthread.examples.credential-use",
        version: "0.1.0",
        digest: `sha256:${"a".repeat(64)}`,
        publisherId: "humanthread",
        nodeType: "io.humanthread.examples.credential.use@1",
        entry: "dist/index.js",
        permissions: ["credential.use"],
        credentialScopes: [
          { name: "GIT_TOKEN", purpose: "git" },
          { name: "DB_PASSWORD", purpose: "database" },
        ],
        projectGrantId: "b".repeat(32),
        networkPolicy: "none",
        package: {
          objectKey: `plugin-packages/${"d".repeat(32)}.htplugin`,
          sizeBytes: 4096,
          archiveSha256: "c".repeat(64),
          provider: "s3",
          scanStatus: "passed",
          expiresAt: "2099-08-24T08:01:00.000Z",
        },
      },
      resources: { gpu: false, unityBuild: false },
      deliveryPolicy: { requireGitDelivery: false },
      grants: [],
      logPolicy: { redactCredentials: true },
    });

    expect(parsed?.plugin?.credentialScopes).toEqual([
      { name: "GIT_TOKEN", purpose: "git" },
      { name: "DB_PASSWORD", purpose: "database" },
    ]);
  });

  it("rejects malformed plugin credential scopes before plugin execution", () => {
    const basePlugin = {
      installationId: "d".repeat(32),
      installationVersionId: "e".repeat(32),
      packageVersionId: "f".repeat(32),
      packageId: "io.humanthread.examples.credential-use",
      version: "0.1.0",
      digest: `sha256:${"a".repeat(64)}`,
      publisherId: "humanthread",
      nodeType: "io.humanthread.examples.credential.use@1",
      entry: "dist/index.js",
      projectGrantId: "b".repeat(32),
      networkPolicy: "none",
      package: {
        objectKey: `plugin-packages/${"d".repeat(32)}.htplugin`,
        sizeBytes: 4096,
        archiveSha256: "c".repeat(64),
        provider: "s3",
        scanStatus: "passed",
        expiresAt: "2099-08-24T08:01:00.000Z",
      },
    };
    const invalidPlugins = [
      { ...basePlugin, permissions: [] },
      { ...basePlugin, permissions: ["credential.use"] },
      {
        ...basePlugin,
        permissions: ["credential.use"],
        credentialScopes: [{ name: "git-token", purpose: "git" }],
      },
      {
        ...basePlugin,
        permissions: ["credential.use"],
        credentialScopes: [{ name: "GIT_TOKEN", purpose: "unknown" }],
      },
      {
        ...basePlugin,
        permissions: ["credential.use"],
        credentialScopes: [
          { name: "GIT_TOKEN", purpose: "git" },
          { name: "GIT_TOKEN", purpose: "database" },
        ],
      },
      {
        ...basePlugin,
        permissions: [],
        credentialScopes: [{ name: "GIT_TOKEN", purpose: "git" }],
      },
    ];

    for (const plugin of invalidPlugins) {
      expect(parseWorkerExecutionSnapshot({
        version: 1,
        workerPoolId: "a".repeat(32),
        resourcePolicyVersion: `sha256:${"9".repeat(64)}`,
        plugin,
        resources: { gpu: false, unityBuild: false },
        deliveryPolicy: { requireGitDelivery: false },
        grants: [],
        logPolicy: { redactCredentials: true },
      })).toBeNull();
    }
  });

  it("rejects an Agent execution snapshot without a repository", () => {
    const { repository: _repository, ...snapshot } = assignment.executionSnapshot;

    expect(parseWorkerExecutionSnapshot(snapshot)).toBeNull();
  });

  it("executes a claimed extension without starting Codex or preparing a repository", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const reportEvent = vi.fn().mockResolvedValue(undefined);
    const prepareWorktree = vi.fn();
    const appServer = vi.fn();
    const executePlugin = vi.fn().mockResolvedValue({
      result: {
        status: "completed",
        outcome: "success",
        output: { startMs: 1_000, endMs: 4_000 },
        artifacts: [],
        effectReceipts: [],
        usage: { durationMs: 3 },
      },
      events: [{
        sequence: 1,
        eventType: "plugin.execute.started",
        payload: { packageId: "io.humanthread.examples.video-trim" },
      }],
      stdoutBytes: 512,
      stderrTail: "",
      durationMs: 3,
    });
    const plugin = {
      installationId: "d".repeat(32),
      installationVersionId: "e".repeat(32),
      packageVersionId: "f".repeat(32),
      packageId: "io.humanthread.examples.video-trim",
      version: "0.1.0",
      digest: `sha256:${"a".repeat(64)}`,
      publisherId: "humanthread",
      nodeType: "io.humanthread.examples.video.trim@1",
      entry: "dist/index.js",
      permissions: ["media.read"],
      credentialScopes: [],
      projectGrantId: "b".repeat(32),
      networkPolicy: "none" as const,
      package: {
        objectKey: `plugin-packages/${"d".repeat(32)}.htplugin`,
        sizeBytes: 4_096,
        archiveSha256: "c".repeat(64),
        provider: "s3",
        scanStatus: "passed",
        expiresAt: "2099-08-24T08:01:00.000Z",
      },
    };
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "worker-1",
        capabilities: {},
        pluginCapabilities: healthyPluginCapabilities(plugin),
        requestedConcurrency: 1,
        stateDirectory: "/state",
      },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          prompt: "",
          executionSnapshot: {
            ...assignment.executionSnapshot,
            model: undefined,
            plugin,
            deliveryPolicy: { requireGitDelivery: false },
          },
          executionCredentials: { apiKey: "" },
        } }),
        heartbeat: vi.fn().mockResolvedValue(undefined),
        reportEvent,
        reportResult,
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree,
      appServer,
      executePlugin,
    });

    await runtime.tick();
    await runtime.drain();

    expect(executePlugin).toHaveBeenCalledOnce();
    expect(executePlugin).toHaveBeenCalledWith({
      plugin,
      input: assignment.inputSnapshot,
      config: undefined,
      attemptId: assignment.loopNodeAttemptId,
      signal: expect.any(AbortSignal),
    });
    expect(prepareWorktree).not.toHaveBeenCalled();
    expect(appServer).not.toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "success",
        output: expect.objectContaining({
          plugin: expect.objectContaining({ output: { startMs: 1_000, endMs: 4_000 } }),
        }),
        artifactRefs: [],
        effectReceipts: [],
      }),
    }));
    expect(lifecycleEventTypes(reportEvent)).toEqual(expect.arrayContaining([
      "worker.plugin.started",
      "plugin.execute.started",
      "worker.plugin.completed",
    ]));
  });

  it("records an observable failure event when plugin execution throws", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const reportEvent = vi.fn().mockResolvedValue(undefined);
    const prepareWorktree = vi.fn();
    const appServer = vi.fn();
    // 插件执行抛错：必须留下可观测记录，否则线上查不到失败原因。
    const executePlugin = vi.fn().mockRejectedValue(
      Object.assign(new Error("plugin archive identity mismatch"), { code: "plugin_archive_mismatch" }),
    );
    const plugin = {
      installationId: "d".repeat(32),
      installationVersionId: "e".repeat(32),
      packageVersionId: "f".repeat(32),
      packageId: "io.humanthread.examples.video-trim",
      version: "0.1.0",
      digest: `sha256:${"a".repeat(64)}`,
      publisherId: "humanthread",
      nodeType: "io.humanthread.examples.video.trim@1",
      entry: "dist/index.js",
      permissions: ["media.read"],
      credentialScopes: [],
      projectGrantId: "b".repeat(32),
      networkPolicy: "none" as const,
      package: {
        objectKey: `plugin-packages/${"d".repeat(32)}.htplugin`,
        sizeBytes: 4_096,
        archiveSha256: "c".repeat(64),
        provider: "s3",
        scanStatus: "passed",
        expiresAt: "2099-08-24T08:01:00.000Z",
      },
    };
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "worker-1",
        capabilities: {},
        pluginCapabilities: healthyPluginCapabilities(plugin),
        requestedConcurrency: 1,
        stateDirectory: "/state",
      },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          prompt: "",
          executionSnapshot: {
            ...assignment.executionSnapshot,
            model: undefined,
            plugin,
            deliveryPolicy: { requireGitDelivery: false },
          },
          executionCredentials: { apiKey: "" },
        } }),
        heartbeat: vi.fn().mockResolvedValue(undefined),
        reportEvent,
        reportResult,
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree,
      appServer,
      executePlugin,
    });

    await runtime.tick();
    await runtime.drain().catch(() => undefined);

    const types = lifecycleEventTypes(reportEvent);
    expect(types).toContain("worker.plugin.started");
    expect(types).toContain("worker.plugin.failed");
    const failed = reportEvent.mock.calls
      .map(([, payload]) => payload as { eventType?: string; payloadSummary?: Record<string, unknown> })
      .find((entry) => entry?.eventType === "worker.plugin.failed");
    expect(failed?.payloadSummary).toMatchObject({
      packageId: plugin.packageId,
      nodeType: plugin.nodeType,
      code: "plugin_archive_mismatch",
    });
    expect(typeof failed?.payloadSummary?.durationMs).toBe("number");
  });

  it("returns a structured plugin wait instead of a normal success result", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const executePlugin = vi.fn().mockResolvedValue({
      result: {
        status: "waiting",
        output: {
          interrupted: true,
          source: "plugin-runtime-fixture",
          reason: "human_review_required",
        },
        wait: {
          resumeToken: "resume-token-1234567890",
          reason: "human_review_required",
          wakeAt: "2099-08-24T08:01:00.000Z",
        },
      },
      events: [],
      stdoutBytes: 0,
      stderrTail: "",
      durationMs: 2,
    });
    const plugin = {
      installationId: "d".repeat(32),
      installationVersionId: "e".repeat(32),
      packageVersionId: "f".repeat(32),
      packageId: "io.humanthread.examples.video-trim",
      version: "0.1.0",
      digest: `sha256:${"a".repeat(64)}`,
      publisherId: "humanthread",
      nodeType: "io.humanthread.examples.video.trim@1",
      entry: "dist/index.js",
      permissions: [],
      credentialScopes: [],
      projectGrantId: "b".repeat(32),
      networkPolicy: "none" as const,
      package: {
        objectKey: `plugin-packages/${"d".repeat(32)}.htplugin`,
        sizeBytes: 4_096,
        archiveSha256: "c".repeat(64),
        provider: "s3",
        scanStatus: "passed",
        expiresAt: "2099-08-24T08:01:00.000Z",
      },
    };
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "worker-1",
        capabilities: {},
        pluginCapabilities: healthyPluginCapabilities(plugin),
        requestedConcurrency: 1,
        stateDirectory: "/state",
      },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          prompt: "",
          inputSnapshot: {},
          executionSnapshot: {
            version: 1,
            workerPoolId: "a".repeat(32),
            resourcePolicyVersion: `sha256:${"9".repeat(64)}`,
            plugin,
            resources: { gpu: false, unityBuild: false },
            deliveryPolicy: { requireGitDelivery: false },
            grants: [],
            logPolicy: { redactCredentials: true },
          },
          executionCredentials: { apiKey: "" },
        } }),
        heartbeat: vi.fn().mockResolvedValue(undefined),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult,
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree: vi.fn(),
      appServer: vi.fn(),
      executePlugin,
    });

    await runtime.tick();
    await runtime.drain();

    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "success",
        output: expect.objectContaining({
          pluginWait: {
            resumeToken: "[redacted]",
            reason: "human_review_required",
            wakeAt: "2099-08-24T08:01:00.000Z",
            state: {
              interrupted: true,
              source: "plugin-runtime-fixture",
              reason: "human_review_required",
            },
          },
        }),
      }),
    }));
  });

  it("passes a verified plugin resume payload to the restarted plugin process", async () => {
    const executePlugin = vi.fn().mockResolvedValue({
      result: { status: "completed", outcome: "success", output: { resumed: true } },
      events: [],
      stdoutBytes: 0,
      stderrTail: "",
      durationMs: 2,
    });
    const plugin = {
      installationId: "d".repeat(32),
      installationVersionId: "e".repeat(32),
      packageVersionId: "f".repeat(32),
      packageId: "io.humanthread.examples.video-trim",
      version: "0.1.0",
      digest: `sha256:${"a".repeat(64)}`,
      publisherId: "humanthread",
      nodeType: "io.humanthread.examples.video.trim@1",
      entry: "dist/index.js",
      permissions: [],
      credentialScopes: [],
      projectGrantId: "b".repeat(32),
      networkPolicy: "none" as const,
      package: {
        objectKey: `plugin-packages/${"d".repeat(32)}.htplugin`,
        sizeBytes: 4_096,
        archiveSha256: "c".repeat(64),
        provider: "s3",
        scanStatus: "passed",
        expiresAt: "2099-08-24T08:01:00.000Z",
      },
    };
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "worker-1",
        capabilities: {},
        pluginCapabilities: healthyPluginCapabilities(plugin),
        requestedConcurrency: 1,
        stateDirectory: "/state",
      },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          prompt: "",
          inputSnapshot: { asset: "media/source.mp4" },
          pluginWaitResume: {
            resumeToken: "resume-token-1234567890",
            reason: "human_review_required",
            wakeAt: "2026-08-24T08:01:00.000Z",
            state: { step: 3 },
          },
          executionSnapshot: {
            ...assignment.executionSnapshot,
            model: undefined,
            plugin,
            deliveryPolicy: { requireGitDelivery: false },
          },
          executionCredentials: { apiKey: "" },
        } }),
        heartbeat: vi.fn().mockResolvedValue(undefined),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree: vi.fn(),
      appServer: vi.fn(),
      executePlugin,
    });

    await runtime.tick();
    await runtime.drain();

    expect(executePlugin).toHaveBeenCalledWith(expect.objectContaining({
      resume: {
        resumeToken: "resume-token-1234567890",
        reason: "human_review_required",
        wakeAt: "2026-08-24T08:01:00.000Z",
        state: { step: 3 },
      },
    }));
  });

  it("refuses to start a network-isolated plugin when the runtime cannot enforce its policy", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const executePlugin = vi.fn();
    const plugin = {
      installationId: "d".repeat(32),
      installationVersionId: "e".repeat(32),
      packageVersionId: "f".repeat(32),
      packageId: "io.humanthread.examples.video-trim",
      version: "0.1.0",
      digest: `sha256:${"a".repeat(64)}`,
      publisherId: "humanthread",
      nodeType: "io.humanthread.examples.video.trim@1",
      entry: "dist/index.js",
      permissions: [],
      credentialScopes: [],
      projectGrantId: "b".repeat(32),
      networkPolicy: "none" as const,
      package: {
        objectKey: `plugin-packages/${"d".repeat(32)}.htplugin`,
        sizeBytes: 4_096,
        archiveSha256: "c".repeat(64),
        provider: "s3" as const,
        scanStatus: "passed" as const,
        expiresAt: "2099-08-24T08:01:00.000Z",
      },
    };
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "worker-1",
        capabilities: {},
        pluginCapabilities: [{
          packageId: plugin.packageId,
          version: plugin.version,
          digest: plugin.digest,
          nodeType: plugin.nodeType,
          protocolVersion: 1,
          isolation: [],
          healthy: true,
        }],
        requestedConcurrency: 1,
        stateDirectory: "/state",
      },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          prompt: "",
          inputSnapshot: {},
          executionSnapshot: {
            version: 1,
            workerPoolId: "a".repeat(32),
            resourcePolicyVersion: `sha256:${"9".repeat(64)}`,
            plugin,
            resources: { gpu: false, unityBuild: false },
            deliveryPolicy: { requireGitDelivery: false },
            grants: [],
            logPolicy: { redactCredentials: true },
          },
          executionCredentials: { apiKey: "" },
        } }),
        heartbeat: vi.fn().mockResolvedValue(undefined),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult,
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree: vi.fn(),
      appServer: vi.fn(),
      executePlugin,
    });

    await runtime.tick();
    await runtime.drain();

    expect(executePlugin).not.toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "failure",
        failure: expect.objectContaining({ code: "plugin_isolation_unavailable" }),
      }),
    }));
  });

  it("treats a legacy frozen plugin without networkPolicy as network-isolated", () => {
    const snapshot = pluginAssignmentFor({
      archive: new Uint8Array([80, 75, 3, 4]),
      digest: `sha256:${"a".repeat(64)}`,
      archiveSha256: "c".repeat(64),
      entry: "dist/index.js",
      nodeType: "io.humanthread.examples.video.trim@1",
      permissions: [],
      version: "0.1.0",
    }).executionSnapshot as unknown as {
      plugin: Record<string, unknown>;
    };
    delete snapshot.plugin.networkPolicy;

    const parsed = parseWorkerExecutionSnapshot(snapshot);
    expect(parsed).not.toBeNull();
    expect(parsed!.plugin?.networkPolicy).toBe("none");
  });

  it.each([
    { name: "null", mutate: (plugin: Record<string, unknown>) => { plugin.networkPolicy = null; } },
    { name: "undefined", mutate: (plugin: Record<string, unknown>) => { plugin.networkPolicy = undefined; } },
    { name: "unknown", mutate: (plugin: Record<string, unknown>) => { plugin.networkPolicy = "localhost"; } },
  ])("rejects a frozen plugin with an explicit $name networkPolicy", ({ mutate }) => {
    const snapshot = pluginAssignmentFor({
      archive: new Uint8Array([80, 75, 3, 4]),
      digest: `sha256:${"a".repeat(64)}`,
      archiveSha256: "c".repeat(64),
      entry: "dist/index.js",
      nodeType: "io.humanthread.examples.video.trim@1",
      permissions: [],
      version: "0.1.0",
    }).executionSnapshot as unknown as {
      plugin: Record<string, unknown>;
    };
    mutate(snapshot.plugin);

    expect(parseWorkerExecutionSnapshot(snapshot)).toBeNull();
  });

  it("refuses to execute a plugin whose frozen scan has not passed", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const executePlugin = vi.fn();
    const plugin = {
      installationId: "d".repeat(32),
      installationVersionId: "e".repeat(32),
      packageVersionId: "f".repeat(32),
      packageId: "io.humanthread.examples.video-trim",
      version: "0.1.0",
      digest: `sha256:${"a".repeat(64)}`,
      publisherId: "humanthread",
      nodeType: "io.humanthread.examples.video.trim@1",
      entry: "dist/index.js",
      permissions: [],
      credentialScopes: [],
      projectGrantId: "b".repeat(32),
      networkPolicy: "none" as const,
      package: {
        objectKey: `plugin-packages/${"d".repeat(32)}.htplugin`,
        sizeBytes: 4_096,
        archiveSha256: "c".repeat(64),
        provider: "s3",
        scanStatus: "pending_scan",
        expiresAt: "2099-08-24T08:01:00.000Z",
      },
    };
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          prompt: "",
          inputSnapshot: {},
          executionSnapshot: {
            version: 1,
            workerPoolId: "a".repeat(32),
            resourcePolicyVersion: `sha256:${"9".repeat(64)}`,
            plugin,
            resources: { gpu: false, unityBuild: false },
            deliveryPolicy: { requireGitDelivery: false },
            grants: [],
            logPolicy: { redactCredentials: true },
          },
          executionCredentials: { apiKey: "" },
        } }),
        heartbeat: vi.fn().mockResolvedValue(undefined),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult,
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree: vi.fn(),
      appServer: vi.fn(),
      executePlugin,
    });

    await runtime.tick();
    await runtime.drain();

    expect(executePlugin).not.toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "failure",
        failure: expect.objectContaining({ code: "plugin_scan_pending" }),
      }),
    }));
  });

  it("redacts secrets from plugin failure summaries and lifecycle events", async () => {
    const secret = "plugin-model-secret-value";
    const reportEvent = vi.fn().mockResolvedValue(undefined);
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const executePlugin = vi.fn().mockResolvedValue({
      result: {
        status: "failed",
        outcome: "failure",
        output: { message: `upstream rejected ${secret}` },
        logs: [{ level: "error", message: `request used ${secret}`, occurredAt: "2026-10-28T00:00:00.000Z" }],
        failure: {
          code: "upstream_rejected",
          message: `upstream rejected ${secret}`,
          retryable: false,
        },
      },
      events: [{ sequence: 1, eventType: "plugin.execute.failed", payload: { message: secret } }],
      stdoutBytes: 0,
      stderrTail: "",
      durationMs: 2,
    });
    const plugin = {
      installationId: "d".repeat(32),
      installationVersionId: "e".repeat(32),
      packageVersionId: "f".repeat(32),
      packageId: "io.humanthread.examples.video-trim",
      version: "0.1.0",
      digest: `sha256:${"a".repeat(64)}`,
      publisherId: "humanthread",
      nodeType: "io.humanthread.examples.video.trim@1",
      entry: "dist/index.js",
      permissions: [],
      credentialScopes: [],
      projectGrantId: "b".repeat(32),
      networkPolicy: "none" as const,
      package: {
        objectKey: `plugin-packages/${"d".repeat(32)}.htplugin`,
        sizeBytes: 4_096,
        archiveSha256: "c".repeat(64),
        provider: "s3",
        scanStatus: "passed",
        expiresAt: "2099-08-24T08:01:00.000Z",
      },
    };
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "worker-1",
        capabilities: {},
        pluginCapabilities: healthyPluginCapabilities(plugin),
        requestedConcurrency: 1,
        stateDirectory: "/state",
      },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          prompt: "",
          inputSnapshot: {},
          executionSnapshot: {
            version: 1,
            workerPoolId: "a".repeat(32),
            resourcePolicyVersion: `sha256:${"9".repeat(64)}`,
            plugin,
            resources: { gpu: false, unityBuild: false },
            deliveryPolicy: { requireGitDelivery: false },
            grants: [],
            logPolicy: { redactCredentials: true },
          },
          executionCredentials: { apiKey: secret },
        } }),
        heartbeat: vi.fn().mockResolvedValue(undefined),
        reportEvent,
        reportResult,
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree: vi.fn(),
      appServer: vi.fn(),
      executePlugin,
    });

    await runtime.tick();
    await runtime.drain();

    const serializedReport = JSON.stringify(reportResult.mock.calls);
    const serializedEvents = JSON.stringify(reportEvent.mock.calls);
    expect(serializedReport).not.toContain(secret);
    expect(serializedEvents).not.toContain(secret);
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        failure: expect.objectContaining({ summary: expect.stringContaining("[redacted]") }),
      }),
    }));
  });

  it("executes the verified plugin archive returned by the platform API", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "ht-plugin-runtime-state-"));
    try {
    const archive = new Uint8Array([80, 75, 3, 4]);
    const downloadPluginPackage = vi.fn().mockResolvedValue(archive);
    const plugin = {
      installationId: "d".repeat(32),
      installationVersionId: "e".repeat(32),
      packageVersionId: "f".repeat(32),
      packageId: "io.humanthread.examples.video-trim",
      version: "0.1.0",
      digest: `sha256:${"a".repeat(64)}`,
      publisherId: "humanthread",
      nodeType: "io.humanthread.examples.video.trim@1",
      entry: "dist/index.js",
      permissions: ["media.read"],
      credentialScopes: [],
      projectGrantId: "b".repeat(32),
      networkPolicy: "none" as const,
      package: {
        objectKey: `plugin-packages/${"d".repeat(32)}.htplugin`,
        sizeBytes: archive.byteLength,
        archiveSha256: "c".repeat(64),
        provider: "s3",
        scanStatus: "passed",
        expiresAt: "2099-08-24T08:01:00.000Z",
      },
    };
    const assignmentForPlugin = {
      ...assignment,
      prompt: "",
        executionSnapshot: {
          version: 1 as const,
          workerPoolId: "a".repeat(32),
          resourcePolicyVersion: `sha256:${"9".repeat(64)}`,
          plugin,
        resources: { gpu: false, unityBuild: false },
        deliveryPolicy: { requireGitDelivery: false },
        grants: [],
        logPolicy: { redactCredentials: true as const },
      },
      executionCredentials: { apiKey: "" },
    };
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "worker-1",
        capabilities: {},
        pluginCapabilities: healthyPluginCapabilities(plugin),
        requestedConcurrency: 1,
        stateDirectory,
      },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "session" }),
        claim: vi.fn().mockResolvedValue({ assignment: assignmentForPlugin }),
        downloadPluginPackage,
        heartbeat: vi.fn().mockResolvedValue(undefined),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree: vi.fn(),
      appServer: vi.fn(),
    });

    await runtime.tick();
    await runtime.drain();

    expect(downloadPluginPackage).toHaveBeenCalledWith(
      { poolId: "a".repeat(32), sessionToken: "session" },
      {
        agentRunId: assignment.agentRunId,
        packageVersionId: plugin.packageVersionId,
        signal: expect.any(AbortSignal),
      },
    );
    expect(downloadPluginPackage).toHaveBeenCalledOnce();
    } finally {
      await removePluginPackage(stateDirectory);
    }
  });

  it("reuses a verified plugin package across assignments by archive digest", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "ht-plugin-runtime-cache-"));
    try {
      const packed = await packageVideoTrimExample(stateDirectory);
      const plugin = {
        installationId: "d".repeat(32),
        installationVersionId: "e".repeat(32),
        packageVersionId: "f".repeat(32),
        packageId: "io.humanthread.examples.video-trim",
        version: packed.version,
        digest: packed.digest,
        publisherId: "humanthread",
        nodeType: packed.nodeType,
        entry: packed.entry,
        permissions: packed.permissions,
        credentialScopes: [],
        projectGrantId: "b".repeat(32),
        networkPolicy: "none" as const,
        package: {
          objectKey: `plugin-packages/${"d".repeat(32)}.htplugin`,
          sizeBytes: packed.archive.byteLength,
          archiveSha256: packed.archiveSha256,
          provider: "s3" as const,
          scanStatus: "passed" as const,
          expiresAt: "2099-08-24T08:01:00.000Z",
        },
      };
      const pluginAssignment: LinuxWorkerAssignment = {
        ...assignment,
        prompt: "",
        inputSnapshot: { asset: "asset_1", durationMs: 5_000 },
        node: { config: { startMs: 1_000, endMs: 4_000 } },
        executionSnapshot: {
          version: 1,
          workerPoolId: "a".repeat(32),
          resourcePolicyVersion: `sha256:${"9".repeat(64)}`,
          plugin,
          resources: { gpu: false, unityBuild: false },
          deliveryPolicy: { requireGitDelivery: false },
          grants: [],
          logPolicy: { redactCredentials: true },
        },
        executionCredentials: { apiKey: "" },
      };
      const downloadPluginPackage = vi.fn().mockResolvedValue(packed.archive);
      const reportResult = vi.fn().mockResolvedValue(undefined);
      const runOnce = async () => {
        const runtime = createWorkerRuntime({
          config: {
            instanceId: "worker-1",
            capabilities: {},
            pluginCapabilities: healthyPluginCapabilities(plugin),
            requestedConcurrency: 1,
            stateDirectory,
          },
          api: {
            register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "session" }),
            claim: vi.fn().mockResolvedValue({ assignment: pluginAssignment }),
            downloadPluginPackage,
            heartbeat: vi.fn().mockResolvedValue(undefined),
            reportEvent: vi.fn().mockResolvedValue(undefined),
            reportResult,
          },
          outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
          prepareWorktree: vi.fn(),
          appServer: vi.fn(),
        });
        await runtime.tick();
        await runtime.drain();
      };

      await runOnce();
      await runOnce();

      expect(downloadPluginPackage).toHaveBeenCalledOnce();
      expect(reportResult).toHaveBeenCalledTimes(2);
      for (const [, result] of reportResult.mock.calls) {
        expect(result).toMatchObject({
          result: {
            outcome: "success",
            output: {
              plugin: {
                status: "completed",
                output: { asset: "asset_1", startMs: 1_000, endMs: 4_000, durationMs: 3_000 },
              },
            },
          },
        });
      }
      const runtimePackage = (await readdir(join(stateDirectory, "plugin-packages"))).find((entry) => entry !== ".staging-");
      expect(runtimePackage).toBe(packed.archiveSha256);
      const packageRoot = join(stateDirectory, "plugin-packages", runtimePackage!, "package");
      expect((await stat(packageRoot)).mode & 0o200).toBe(0);
      expect((await stat(join(packageRoot, "dist/index.js"))).mode & 0o777).toBe(0o600);
    } finally {
      await removePluginPackage(stateDirectory);
    }
  });

  it("redownloads a cached plugin when its extracted entry no longer matches the archive", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "ht-plugin-runtime-tampered-cache-"));
    try {
      const packed = await packageVideoTrimExample(stateDirectory);
      const pluginAssignment = pluginAssignmentFor(packed);
      const downloadPluginPackage = vi.fn().mockResolvedValue(packed.archive);
      const reportResult = vi.fn().mockResolvedValue(undefined);
      const runOnce = async () => {
        const runtime = createWorkerRuntime({
          config: {
            instanceId: "worker-1",
            capabilities: {},
            pluginCapabilities: healthyPluginCapabilities(pluginAssignmentFor(packed).executionSnapshot.plugin!),
            requestedConcurrency: 1,
            stateDirectory,
          },
          api: {
            register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "session" }),
            claim: vi.fn().mockResolvedValue({ assignment: pluginAssignment }),
            downloadPluginPackage,
            heartbeat: vi.fn().mockResolvedValue(undefined),
            reportEvent: vi.fn().mockResolvedValue(undefined),
            reportResult,
          },
          outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
          prepareWorktree: vi.fn(),
          appServer: vi.fn(),
        });
        await runtime.tick();
        await runtime.drain();
      };

      await runOnce();
      const entry = join(stateDirectory, "plugin-packages", packed.archiveSha256, "package", packed.entry);
      await writeFile(entry, "process.exit(0);\n");
      await runOnce();

      expect(downloadPluginPackage).toHaveBeenCalledTimes(2);
      expect(reportResult).toHaveBeenCalledTimes(2);
      for (const [, result] of reportResult.mock.calls) {
        expect(result).toMatchObject({
          result: {
            outcome: "success",
            output: { plugin: { status: "completed" } },
          },
        });
      }
    } finally {
      await removePluginPackage(stateDirectory);
    }
  });

  it("serializes concurrent plugin installation by archive digest and leaves no staging directory", async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), "ht-plugin-runtime-race-"));
    try {
      const packed = await packageVideoTrimExample(stateDirectory);
      const pluginAssignment = pluginAssignmentFor(packed);
      const downloadPluginPackage = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return packed.archive;
      });
      const reportResult = vi.fn().mockResolvedValue(undefined);
      const runOnce = async () => {
        const runtime = createWorkerRuntime({
          config: {
            instanceId: "worker-1",
            capabilities: {},
            pluginCapabilities: healthyPluginCapabilities(pluginAssignmentFor(packed).executionSnapshot.plugin!),
            requestedConcurrency: 1,
            stateDirectory,
          },
          api: {
            register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "session" }),
            claim: vi.fn().mockResolvedValue({ assignment: pluginAssignment }),
            downloadPluginPackage,
            heartbeat: vi.fn().mockResolvedValue(undefined),
            reportEvent: vi.fn().mockResolvedValue(undefined),
            reportResult,
          },
          outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
          prepareWorktree: vi.fn(),
          appServer: vi.fn(),
        });
        await runtime.tick();
        await runtime.drain();
      };

      await Promise.all([runOnce(), runOnce()]);

      const cacheEntries = await readdir(join(stateDirectory, "plugin-packages"));
      expect(downloadPluginPackage).toHaveBeenCalledOnce();
      expect(reportResult).toHaveBeenCalledTimes(2);
      expect(cacheEntries.filter((entry) => entry.startsWith(".staging-"))).toEqual([]);
      expect(cacheEntries).toContain(packed.archiveSha256);
    } finally {
      await removePluginPackage(stateDirectory);
    }
  });

  it("fails a plugin assignment when downloaded archive facts differ from the claim", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const archive = new Uint8Array([80, 75, 3, 4]);
    const plugin = {
      installationId: "d".repeat(32),
      installationVersionId: "e".repeat(32),
      packageVersionId: "f".repeat(32),
      packageId: "io.humanthread.examples.video-trim",
      version: "0.1.0",
      digest: `sha256:${"a".repeat(64)}`,
      publisherId: "humanthread",
      nodeType: "io.humanthread.examples.video.trim@1",
      entry: "dist/index.js",
      permissions: [],
      credentialScopes: [],
      projectGrantId: "b".repeat(32),
      networkPolicy: "none" as const,
      package: {
        objectKey: `plugin-packages/${"d".repeat(32)}.htplugin`,
        sizeBytes: archive.byteLength,
        archiveSha256: "0".repeat(64),
        provider: "s3",
        scanStatus: "passed",
        expiresAt: "2099-08-24T08:01:00.000Z",
      },
    };
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "worker-1",
        capabilities: {},
        pluginCapabilities: healthyPluginCapabilities(plugin),
        requestedConcurrency: 1,
        stateDirectory: "/state",
      },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          prompt: "",
          executionSnapshot: {
            version: 1,
            workerPoolId: "a".repeat(32),
            resourcePolicyVersion: `sha256:${"9".repeat(64)}`,
            plugin,
            resources: { gpu: false, unityBuild: false },
            deliveryPolicy: { requireGitDelivery: false },
            grants: [],
            logPolicy: { redactCredentials: true },
          },
          executionCredentials: { apiKey: "" },
        } }),
        downloadPluginPackage: vi.fn().mockResolvedValue(archive),
        heartbeat: vi.fn().mockResolvedValue(undefined),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult,
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree: vi.fn(),
      appServer: vi.fn(),
    });

    await runtime.tick();
    await runtime.drain();

    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "failure",
        failure: expect.objectContaining({ code: "plugin_archive_mismatch" }),
      }),
    }));
  });

  it("fails a plugin assignment when the runtime has no package download client", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const plugin = {
      installationId: "d".repeat(32),
      installationVersionId: "e".repeat(32),
      packageVersionId: "f".repeat(32),
      packageId: "io.humanthread.examples.video-trim",
      version: "0.1.0",
      digest: `sha256:${"a".repeat(64)}`,
      publisherId: "humanthread",
      nodeType: "io.humanthread.examples.video.trim@1",
      entry: "dist/index.js",
      permissions: [],
      credentialScopes: [],
      projectGrantId: "b".repeat(32),
      networkPolicy: "none" as const,
      package: {
        objectKey: `plugin-packages/${"d".repeat(32)}.htplugin`,
        sizeBytes: 4096,
        archiveSha256: "c".repeat(64),
        provider: "s3",
        scanStatus: "passed",
        expiresAt: "2099-08-24T08:01:00.000Z",
      },
    };
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "worker-1",
        capabilities: {},
        pluginCapabilities: healthyPluginCapabilities(plugin),
        requestedConcurrency: 1,
        stateDirectory: "/state",
      },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          prompt: "",
          executionSnapshot: {
            version: 1,
            workerPoolId: "a".repeat(32),
            resourcePolicyVersion: `sha256:${"9".repeat(64)}`,
            plugin,
            resources: { gpu: false, unityBuild: false },
            deliveryPolicy: { requireGitDelivery: false },
            grants: [],
            logPolicy: { redactCredentials: true },
          },
          executionCredentials: { apiKey: "" },
        } }),
        heartbeat: vi.fn().mockResolvedValue(undefined),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult,
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree: vi.fn(),
      appServer: vi.fn(),
    });

    await runtime.tick();
    await runtime.drain();

    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "failure",
        failure: expect.objectContaining({ code: "executor_not_configured" }),
      }),
    }));
  });

  it("marks a temporarily unavailable plugin archive download as transient and retryable", async () => {
    const packed = await packageVideoTrimExample(await mkdtemp(join(tmpdir(), "ht-plugin-runtime-storage-")));
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "worker-1",
        capabilities: {},
        pluginCapabilities: healthyPluginCapabilities(pluginAssignmentFor(packed).executionSnapshot.plugin!),
        requestedConcurrency: 1,
        stateDirectory: "/state",
      },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "session" }),
        claim: vi.fn().mockResolvedValue({ assignment: pluginAssignmentFor(packed) }),
        downloadPluginPackage: vi.fn().mockRejectedValue(Object.assign(
          new Error("Plugin package storage is temporarily unavailable"),
          { code: "plugin_storage_unavailable", status: 503 },
        )),
        heartbeat: vi.fn().mockResolvedValue(undefined),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult,
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree: vi.fn(),
      appServer: vi.fn(),
    });

    await runtime.tick();
    await runtime.drain();

    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "failure",
        failure: expect.objectContaining({
          code: "plugin_storage_unavailable",
          categoryHint: "transient_technical",
          retryHint: expect.objectContaining({ recommended: true }),
        }),
      }),
    }));
  });

  it.each([1, 2])("retries a transient heartbeat failure at boundary %s without restarting the assignment", async (failedCall) => {
    let calls = 0;
    const heartbeat = vi.fn(async () => {
      if (++calls === failedCall) throw new TypeError("fetch failed");
    });
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const prepareWorktree = vi.fn().mockResolvedValue(deliveredWorktree);
    const start = vi.fn().mockResolvedValue(undefined);
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "session" }),
        claim: vi.fn().mockResolvedValue({ assignment: cloneAssignment("claude") }),
        heartbeat, reportEvent: vi.fn().mockResolvedValue(undefined), reportResult,
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree, appServer: vi.fn(),
      providerHarness: async () => ({
        start, stop: vi.fn().mockResolvedValue(undefined),
        runTurn: async function* () { yield { type: "run.completed" as const, result: {} }; },
      }),
    });
    await runtime.tick();
    await runtime.drain();
    expect(prepareWorktree).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({ outcome: "success" }),
    }));
    expect(new Set(heartbeat.mock.calls.map((call) => JSON.stringify(call))).size).toBe(1);
  });

  it.each([
    { name: "persistent connection failure", error: new TypeError("fetch failed"), attempts: 3 },
    { name: "persistent timeout", error: Object.assign(new Error("timeout"), { code: "provider_transport_timeout" }), attempts: 3 },
    { name: "superseded lease", error: Object.assign(new Error("superseded"), { code: "stale_lease" }), attempts: 1 },
    { name: "policy denial", error: Object.assign(new Error("denied"), { code: "policy_denied" }), attempts: 1 },
  ])("keeps heartbeat retries bounded and fails closed for $name", async ({ error, attempts }) => {
    const heartbeat = vi.fn().mockRejectedValue(error);
    const prepareWorktree = vi.fn();
    const providerHarness = vi.fn();
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "session" }),
        claim: vi.fn().mockResolvedValue({ assignment: cloneAssignment("claude") }),
        heartbeat, reportEvent: vi.fn().mockResolvedValue(undefined), reportResult,
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree, appServer: vi.fn(), providerHarness,
    });
    await runtime.tick();
    await runtime.drain();
    expect(heartbeat).toHaveBeenCalledTimes(attempts);
    expect(prepareWorktree).not.toHaveBeenCalled();
    expect(providerHarness).not.toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({ outcome: "failure" }),
    }));
  });

  it.each(["codex", "deepseek", "claude"] as const)(
    "parses a %s execution snapshot",
    (provider) => {
      expect(parseWorkerExecutionSnapshot(cloneAssignment(provider).executionSnapshot)?.model?.provider)
        .toBe(provider);
    },
  );

  it("normalizes a legacy snapshot without a provider to Codex", () => {
    const legacy = cloneAssignment("codex").executionSnapshot as unknown as {
      model: Record<string, unknown>;
    };
    delete legacy.model.provider;

    expect(parseWorkerExecutionSnapshot(legacy)?.model?.provider).toBe("codex");
  });

  it("rejects an execution snapshot with an unknown provider", () => {
    const invalid = cloneAssignment("codex").executionSnapshot as unknown as {
      model: Record<string, unknown>;
    };
    invalid.model.provider = "openai";

    expect(parseWorkerExecutionSnapshot(invalid)).toBeNull();
  });

  it("derives a stable 32-character process generation from the injected uuid", () => {
    const epoch = createWorkerProcessEpoch(() => "11111111-2222-3333-4444-555555555555");

    expect(epoch).toMatch(/^[a-f0-9]{32}$/u);
    expect(createWorkerProcessEpoch(() => "11111111-2222-3333-4444-555555555555")).toBe(epoch);
    expect(createWorkerProcessEpoch(() => "99999999-2222-3333-4444-555555555555")).not.toBe(epoch);
  });

  it("registers one stable process generation for the whole runtime and reuses it after reconnect", async () => {
    const pluginCapabilities = [{
      packageId: "io.humanthread.examples.video-trim",
      version: "0.1.0",
      digest: `sha256:${"a".repeat(64)}`,
      nodeType: "io.humanthread.examples.video.trim@1",
      protocolVersion: 1 as const,
      isolation: [{ engine: "linux_netns" as const, network: "none" as const, healthy: true }],
      healthy: true,
    }];
    const register = vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" });
    const claim = vi.fn().mockResolvedValue({ assignment: null });
    const processEpoch = "9".repeat(32);
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "worker-1",
        capabilities: {},
        pluginCapabilities,
        requestedConcurrency: 1,
        stateDirectory: "/state",
      },
      api: {
        register,
        claim,
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult: vi.fn().mockResolvedValue(undefined),
        heartbeat: vi.fn().mockResolvedValue(undefined),
        isSessionActive: vi.fn().mockResolvedValue(true),
        acknowledgeValidationChallenge: vi.fn().mockResolvedValue(undefined),
        acknowledgeTuiPageCallback: vi.fn().mockResolvedValue({ status: "running", loopRunId: "loop_run_1", loopNodeRunId: "node_run_1" }),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn(),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined),
        request: vi.fn().mockResolvedValue({}),
        subscribe: vi.fn(() => () => undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        endpoint: () => "ws://127.0.0.1:0",
      }),
      createProcessEpoch: () => processEpoch,
    });

    await runtime.tick();
    await runtime.tick();

    expect(register).toHaveBeenCalledTimes(1);
    const [registration] = register.mock.calls[0] as [{ processEpoch: string }];
    expect(registration.processEpoch).toBe(processEpoch);
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ pluginCapabilities }));
  });

  it("starts the live-session connector before worktree preparation and reports ordered phases", async () => {
    const order: string[] = [];
    const phases: Array<{ phase: string; status: string }> = [];
    const connector = {
      start: vi.fn(async () => { order.push("connector.start"); }),
      heartbeat: vi.fn(async () => undefined),
      publish: vi.fn(async () => undefined),
      publishPhase: vi.fn(async (phase: { phase: string; status: string }) => { phases.push(phase); }),
      attachInputHandlers: vi.fn(),
      attachReplayHandler: vi.fn(),
      attachPageProxyHandler: vi.fn(),
      attachPageCallbackHandler: vi.fn(),
      attachPageRegisterHandler: vi.fn(),
      publishReplayChunk: vi.fn(),
      publishReplayState: vi.fn(),
      publishPageCallback: vi.fn(),
      publishPageCallbackAck: vi.fn(),
      close: vi.fn(async () => undefined),
      state: () => "online" as const,
    };
    const onLiveSession = vi.fn().mockResolvedValue({ close: vi.fn().mockResolvedValue(undefined) });
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          liveSession: {
            sessionId: "d".repeat(32),
            relayUrl: "wss://www.humanthread.cn/live-session/execution",
            authorization: "lst1.payload.signature",
            initialCols: 120,
            initialRows: 36,
            runtime: {
              endpoint: "https://model.example.com/v1",
              apiKey: "worker-model-key",
              model: "gpt-5.6-sol",
              reasoningEffort: "high",
            },
          },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult: vi.fn().mockResolvedValue(undefined),
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      createLiveSessionConnector: vi.fn(() => connector),
      prepareWorktree: vi.fn(async (input: {
        reportPhase?: (event: WorkerWorktreePhaseEvent) => void | Promise<void>;
      }) => {
        order.push("prepareWorktree");
        await input.reportPhase?.({ phase: "git.fetch", status: "succeeded" });
        await input.reportPhase?.({ phase: "worktree.prepare", status: "succeeded", action: "reuse" });
        await input.reportPhase?.({ phase: "checkout.verify", status: "succeeded" });
        return deliveredWorktree;
      }),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined),
        request: vi.fn()
          .mockResolvedValueOnce({ thread: { id: "thread_live_1" } })
          .mockResolvedValueOnce({ turn: { id: "turn_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => {
          onNotification = listener;
          return () => undefined;
        }),
        stop: vi.fn().mockResolvedValue(undefined),
        endpoint: () => "ws://127.0.0.1:32123",
      }),
      onLiveSession,
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onLiveSession).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(phases.some((phase) => phase.phase === "app_server.start")).toBe(true));

    expect(order[0]).toBe("connector.start");
    expect(order).toContain("prepareWorktree");
    expect(order.indexOf("connector.start")).toBeLessThan(order.indexOf("prepareWorktree"));
    const phaseNames = phases.map((phase) => phase.phase);
    expect(phaseNames.indexOf("repository.configuration_check")).toBeLessThan(phaseNames.indexOf("git.fetch"));
    expect(phaseNames.indexOf("git.fetch")).toBeLessThan(phaseNames.indexOf("worktree.prepare"));
    expect(phaseNames.indexOf("worktree.prepare")).toBeLessThan(phaseNames.indexOf("checkout.verify"));
    expect(phaseNames.indexOf("checkout.verify")).toBeLessThan(phaseNames.indexOf("app_server.start"));

    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();
    await execution;
  });

  it("synchronizes the platform rule branch after worktree preparation and before starting the Agent", async () => {
    const order: string[] = [];
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const executionFailures: unknown[] = [];
    const reportEvent = vi.fn().mockResolvedValue(undefined);
    const request = vi.fn()
      .mockResolvedValueOnce({ thread: { id: "thread_1" } })
      .mockResolvedValueOnce({ turn: { id: "turn_1" } });
    const syncGit = vi.fn(async () => {
      order.push("syncGit");
      return { branch: "main", sourceCommit: "c".repeat(40), headCommit: "d".repeat(40) };
    });
    const appServerStart = vi.fn(async () => { order.push("appServer.start"); });
    const appServer = vi.fn(() => ({
      start: appServerStart,
      request,
      subscribe: vi.fn().mockImplementation((listener) => {
        onNotification = listener;
        return () => undefined;
      }),
      stop: vi.fn().mockResolvedValue(undefined),
    }));
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          executionSnapshot: {
            ...assignment.executionSnapshot,
            repository: {
              ...assignment.executionSnapshot.repository,
              branch: "main",
              branchPolicy: { allowedBranches: ["main"] },
              sync: { version: 1, remote: "origin", policy: "merge_source", branch: "main" },
            },
          },
        } }),
        reportEvent,
        reportResult,
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn(async () => {
        order.push("prepareWorktree");
        return { ...deliveredWorktree, syncGit };
      }),
      appServer,
      onExecutionFailure(failure) { executionFailures.push(failure); },
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    if (!onNotification) {
      const terminal = reportResult.mock.calls.at(-1)?.[1] as { result?: { output?: unknown } } | undefined;
      throw new Error(`Worker stopped before Agent startup: ${JSON.stringify(terminal?.result?.output, null, 2)}`);
    }
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();
    await execution;

    expect(order).toEqual(["prepareWorktree", "syncGit", "appServer.start"]);
    expect(syncGit).toHaveBeenCalledOnce();
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({ outcome: "success" }),
    }));
  });

  it("executes a Worker-owned Git sync action without starting a model or App Server", async () => {
    const syncGit = vi.fn().mockResolvedValue({
      branch: "main",
      sourceCommit: "c".repeat(40),
      headCommit: "d".repeat(40),
    });
    const appServer = vi.fn();
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const { model: _model, ...snapshotWithoutModel } = assignment.executionSnapshot;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          node: {
            key: "sync_worker_git",
            label: "同步 Worker Git 规则",
            type: "platform_action",
            executionTarget: "worker",
            action: "worker.git.sync",
          },
          inputSnapshot: { objective: "保留下游任务目标", sourceBranch: "main" },
          executionSnapshot: {
            ...snapshotWithoutModel,
            repository: {
              ...assignment.executionSnapshot.repository,
              branch: "main",
              branchPolicy: { allowedBranches: ["main"] },
              sync: { version: 1, remote: "origin", policy: "merge_source", branch: "main" },
            },
          },
          executionCredentials: { apiKey: "" },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult,
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue({ ...deliveredWorktree, syncGit }),
      appServer,
    });

    await runtime.tick();
    await vi.waitFor(() => expect(runtime.state()).toBe("idle"));

    expect(syncGit).toHaveBeenCalledOnce();
    expect(appServer).not.toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "success",
        output: expect.objectContaining({
          action: "worker.git.sync",
          objective: "保留下游任务目标",
          sourceBranch: "main",
          gitSync: { branch: "main", sourceCommit: "c".repeat(40), headCommit: "d".repeat(40) },
        }),
      }),
    }));
  });

  it("reports Worker Git sync failures without constructing an App Server", async () => {
    const syncGit = vi.fn().mockRejectedValue(Object.assign(new Error("conflict"), { code: "git_sync_conflict" }));
    const appServer = vi.fn();
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const { model: _model, ...snapshotWithoutModel } = assignment.executionSnapshot;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          node: { key: "sync_worker_git", label: "同步 Worker Git 规则", type: "platform_action", executionTarget: "worker", action: "worker.git.sync" },
          executionSnapshot: {
            ...snapshotWithoutModel,
            repository: {
              ...assignment.executionSnapshot.repository,
              branch: "main",
              branchPolicy: { allowedBranches: ["main"] },
              sync: { version: 1, remote: "origin", policy: "merge_source", branch: "main" },
            },
          },
          executionCredentials: { apiKey: "" },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult,
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue({ ...deliveredWorktree, syncGit }),
      appServer,
    });

    await runtime.tick();
    await vi.waitFor(() => expect(runtime.state()).toBe("degraded"));

    expect(appServer).not.toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "failure",
        failure: expect.objectContaining({ code: "git_sync_conflict" }),
      }),
    }));
  });

  it("persists each execution phase transition so the Loop page can reload it", async () => {
    const phases: Array<{ phase: string; status: string; startedAt: string; finishedAt: string | null }> = [];
    const lifecycleEvents: Array<{ eventType: string; payloadSummary: unknown }> = [];
    const connector = {
      start: vi.fn(async () => undefined),
      heartbeat: vi.fn(async () => undefined),
      publish: vi.fn(async () => undefined),
      publishPhase: vi.fn(async (phase: { phase: string; status: string; startedAt: string; finishedAt: string | null }) => {
        phases.push(phase);
      }),
      attachInputHandlers: vi.fn(),
      attachReplayHandler: vi.fn(),
      attachPageProxyHandler: vi.fn(),
      attachPageCallbackHandler: vi.fn(),
      attachPageRegisterHandler: vi.fn(),
      publishReplayChunk: vi.fn(),
      publishReplayState: vi.fn(),
      publishPageCallback: vi.fn(),
      publishPageCallbackAck: vi.fn(),
      close: vi.fn(async () => undefined),
      state: () => "online" as const,
    };
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          liveSession: {
            sessionId: "d".repeat(32),
            relayUrl: "wss://www.humanthread.cn/live-session/execution",
            authorization: "lst1.payload.signature",
            initialCols: 120,
            initialRows: 36,
            runtime: {
              endpoint: "https://model.example.com/v1",
              apiKey: "worker-model-key",
              model: "gpt-5.6-sol",
              reasoningEffort: "high",
            },
          },
        } }),
        reportEvent: vi.fn(async (_session, event: { eventType: string; payloadSummary: unknown }) => {
          lifecycleEvents.push({ eventType: event.eventType, payloadSummary: event.payloadSummary });
        }),
        reportResult: vi.fn().mockResolvedValue(undefined),
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      createLiveSessionConnector: vi.fn(() => connector),
      prepareWorktree: vi.fn(async (input: {
        reportPhase?: (event: WorkerWorktreePhaseEvent) => void | Promise<void>;
      }) => {
        await input.reportPhase?.({ phase: "git.fetch", status: "running" });
        await input.reportPhase?.({ phase: "git.fetch", status: "succeeded" });
        return deliveredWorktree;
      }),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined),
        request: vi.fn()
          .mockResolvedValueOnce({ thread: { id: "thread_live_1" } })
          .mockResolvedValueOnce({ turn: { id: "turn_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => {
          onNotification = listener;
          return () => undefined;
        }),
        stop: vi.fn().mockResolvedValue(undefined),
        endpoint: () => "ws://127.0.0.1:32123",
      }),
      onLiveSession: vi.fn().mockResolvedValue({ close: vi.fn().mockResolvedValue(undefined) }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(
      lifecycleEvents.filter((event) => event.eventType === "loop.node.execution_phase_changed").length,
    ).toBeGreaterThanOrEqual(4));
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();
    await execution;

    const durablePhases = lifecycleEvents
      .filter((event) => event.eventType === "loop.node.execution_phase_changed")
      .map((event) => event.payloadSummary as { phase: string; status: string });
    // The relay frame is display-only; without this durable event the attempt
    // snapshot stays null and the Loop page always renders "无阶段记录".
    expect(durablePhases).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: "repository.configuration_check", status: "succeeded" }),
      expect.objectContaining({ phase: "git.fetch", status: "running" }),
      expect.objectContaining({ phase: "git.fetch", status: "succeeded" }),
      expect.objectContaining({ phase: "app_server.start", status: "succeeded" }),
    ]));
    expect(phases.length).toBeGreaterThan(0);
  });

  it("stops persisting phase events once a lifecycle event is only queued for replay", async () => {
    // A phase event must not advance the platform's monotonic event fence past
    // a lifecycle event that is still sitting in the outbox, otherwise the
    // replayed lifecycle evidence is rejected as stale.
    const reportedEventTypes: string[] = [];
    const reportEvent = vi.fn(async (_session: unknown, event: { eventType: string }) => {
      reportedEventTypes.push(event.eventType);
      if (event.eventType === "worker.app_server.started") {
        throw Object.assign(new Error("platform unavailable"), { code: "provider_transport_error" });
      }
    });
    const outbox = {
      enqueue: vi.fn().mockResolvedValue(undefined),
      read: vi.fn().mockResolvedValue([]),
      acknowledge: vi.fn().mockResolvedValue(undefined),
    };
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment }),
        reportEvent,
        reportResult: vi.fn().mockResolvedValue(undefined),
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox,
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined),
        request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
      now: () => new Date("2026-08-24T08:00:00.000Z"),
    });

    await runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();

    const firstFailureIndex = reportedEventTypes.indexOf("worker.app_server.started");
    expect(firstFailureIndex).toBeGreaterThanOrEqual(0);
    // Nothing after the transport failure may reach the platform directly; the
    // outbox-owned lifecycle events carry the rest of the stream.
    expect(reportedEventTypes.slice(firstFailureIndex + 1)).not.toContain("loop.node.execution_phase_changed");
    expect(outbox.enqueue).toHaveBeenCalled();
  });

  it("keeps executing when the live-session connector cannot connect", async () => {
    const connector = {
      start: vi.fn(async () => { throw Object.assign(new Error("relay offline"), { code: "internal_connector_offline" }); }),
      heartbeat: vi.fn(async () => undefined),
      publish: vi.fn(async () => undefined),
      publishPhase: vi.fn(async () => undefined),
      attachInputHandlers: vi.fn(),
      attachReplayHandler: vi.fn(),
      attachPageProxyHandler: vi.fn(),
      attachPageCallbackHandler: vi.fn(),
      attachPageRegisterHandler: vi.fn(),
      publishReplayChunk: vi.fn(),
      publishReplayState: vi.fn(),
      publishPageCallback: vi.fn(),
      publishPageCallbackAck: vi.fn(),
      close: vi.fn(async () => undefined),
      state: () => "reconnecting" as const,
    };
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          liveSession: {
            sessionId: "e".repeat(32),
            relayUrl: "wss://www.humanthread.cn/live-session/execution",
            authorization: "lst1.payload.signature",
            initialCols: 120,
            initialRows: 36,
            runtime: {
              endpoint: "https://model.example.com/v1",
              apiKey: "worker-model-key",
              model: "gpt-5.6-sol",
              reasoningEffort: "high",
            },
          },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult,
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      createLiveSessionConnector: vi.fn(() => connector),
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined),
        request: vi.fn()
          .mockResolvedValueOnce({ thread: { id: "thread_degraded_1" } })
          .mockResolvedValueOnce({ turn: { id: "turn_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => {
          queueMicrotask(() => listener({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } }));
          return () => undefined;
        }),
        stop: vi.fn().mockResolvedValue(undefined),
        endpoint: () => "ws://127.0.0.1:32123",
      }),
      onLiveSession: vi.fn().mockResolvedValue({ close: vi.fn().mockResolvedValue(undefined) }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(reportResult).toHaveBeenCalled());
    await runtime.drain();
    await execution;
    expect(reportResult).toHaveBeenCalled();
  });

  it("uploads generated review HTML and reports its storage key as an Artifact reference", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const uploadArtifact = vi.fn().mockResolvedValue({
      storageKey: `loop-review-artifacts/${"b".repeat(32)}/${"a".repeat(32)}.html`,
      relativePath: "generated/reviews/chapter-plan.html",
    });
    const collectReviewArtifacts = vi.fn().mockResolvedValue([
      { relativePath: "generated/reviews/chapter-plan.html", content: "<html>review</html>" },
      { relativePath: "generated/reports/ignored.html", content: "<html>ignored</html>" },
    ]);
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          executionSnapshot: { ...assignment.executionSnapshot, deliveryPolicy: { requireGitDelivery: false } },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined),
        uploadArtifact,
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue("/state/worktree"),
      collectReviewArtifacts,
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined), request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: { summary: "done" } } } });
    await runtime.drain();
    await execution;

    expect(uploadArtifact).toHaveBeenCalledTimes(1);
    expect(uploadArtifact).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      agentRunId: "agent_run_1",
      loopRunId: "loop_run_1",
      loopNodeRunId: "loop_node_run_1",
      loopNodeAttemptId: "loop_attempt_1",
      attemptNo: 1,
      leaseGeneration: 2,
      relativePath: "generated/reviews/chapter-plan.html",
      content: "<html>review</html>",
    }));
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        artifactRefs: [`loop-review-artifacts/${"b".repeat(32)}/${"a".repeat(32)}.html`],
      }),
    }));
  });

  it("确认无副作用 challenge 而不创建 worktree、模型会话或业务事件", async () => {
    const acknowledgeValidationChallenge = vi.fn().mockResolvedValue(undefined);
    const prepareWorktree = vi.fn();
    const appServer = vi.fn();
    const reportEvent = vi.fn();
    const reportResult = vi.fn();
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: { id: "c".repeat(32), kind: "worker_validation", sideEffect: false } }),
        acknowledgeValidationChallenge,
        reportEvent,
        reportResult,
        heartbeat: vi.fn(),
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree,
      appServer,
    });

    await runtime.tick();

    expect(acknowledgeValidationChallenge).toHaveBeenCalledWith(
      expect.objectContaining({ sessionToken: "htwps_session" }),
      { id: "c".repeat(32), kind: "worker_validation", sideEffect: false },
    );
    expect(prepareWorktree).not.toHaveBeenCalled();
    expect(appServer).not.toHaveBeenCalled();
    expect(reportEvent).not.toHaveBeenCalled();
    expect(reportResult).not.toHaveBeenCalled();
  });

  it("registers Kubernetes runtime and task group metadata for replica aggregation", async () => {
    const register = vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" });
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "ht-agnet-7b9c5d6f8-abcde",
        runtime: "kubernetes",
        taskGroupName: "ht-agnet",
        capabilities: {},
        requestedConcurrency: 1,
        stateDirectory: "/state",
      },
      api: {
        register,
        claim: vi.fn().mockResolvedValue({ assignment: null }),
        reportEvent: vi.fn(),
        reportResult: vi.fn(),
        heartbeat: vi.fn(),
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree: vi.fn(),
      appServer: vi.fn(),
    });

    await runtime.tick();

    expect(register).toHaveBeenCalledWith({
      instanceId: "ht-agnet-7b9c5d6f8-abcde",
      runtime: "kubernetes",
      taskGroupName: "ht-agnet",
      capabilities: {},
      requestedConcurrency: 1,
      processEpoch: expect.stringMatching(/^[a-f0-9]{32}$/u),
    });
  });

  it("retains stale assignment outbox records for late recovery without blocking newer assignments", async () => {
    const staleEvent = {
      ...assignment,
      agentRunId: "agent_run_stale",
      loopRunId: "loop_run_old",
      loopNodeRunId: "loop_node_old",
      loopNodeAttemptId: "loop_attempt_old",
    };
    const staleRecord = {
      id: "outbox-stale-event",
      type: "event",
      createdAt: "2026-08-24T08:00:00.000Z",
      payload: {
        event: {
          agentRunId: staleEvent.agentRunId,
          loopRunId: staleEvent.loopRunId,
          loopNodeRunId: staleEvent.loopNodeRunId,
          loopNodeAttemptId: staleEvent.loopNodeAttemptId,
          attemptNo: 1,
          leaseGeneration: 1,
          sequence: 1,
          eventType: "worker.stage.completed",
          occurredAt: "2026-08-24T08:00:00.000Z",
          payloadSummary: {},
        },
      },
    };
    const acknowledge = vi.fn().mockResolvedValue(undefined);
    const reportEvent = vi.fn().mockRejectedValue(Object.assign(new Error("stale"), { code: "stale_lease" }));
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: null }),
        reportEvent,
        reportResult: vi.fn(),
        heartbeat: vi.fn(),
      },
      outbox: {
        enqueue: vi.fn(),
        read: vi.fn().mockResolvedValue([staleRecord]),
        acknowledge,
      },
      prepareWorktree: vi.fn(),
      appServer: vi.fn(),
    });

    await runtime.tick();

    expect(reportEvent).toHaveBeenCalledTimes(1);
    expect(acknowledge).not.toHaveBeenCalled();
  });

  it("终止性错误（身份不匹配）记录直接丢弃，不阻塞后续认领", async () => {
    const record = {
      id: "outbox-scope-mismatch",
      type: "event",
      createdAt: new Date().toISOString(),
      payload: {
        event: {
          agentRunId: "agent_run_1", loopRunId: "loop_run_1", loopNodeRunId: "loop_node_1",
          loopNodeAttemptId: "loop_attempt_1", attemptNo: 1, leaseGeneration: 1, sequence: 1,
          eventType: "worker.stage.completed", occurredAt: new Date().toISOString(), payloadSummary: {},
        },
      },
    };
    const acknowledge = vi.fn().mockResolvedValue(undefined);
    const claim = vi.fn().mockResolvedValue({ assignment: null });
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim,
        reportEvent: vi.fn().mockRejectedValue(Object.assign(new Error("mismatch"), { code: "worker_session_scope_mismatch" })),
        reportResult: vi.fn(),
        heartbeat: vi.fn(),
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([record]), acknowledge },
      prepareWorktree: vi.fn(),
      appServer: vi.fn(),
    });

    await runtime.tick();

    // 记录被确认丢弃，且本轮继续认领新任务（没有被阻塞）。
    expect(acknowledge).toHaveBeenCalledWith(["outbox-scope-mismatch"]);
    expect(claim).toHaveBeenCalled();
  });

  it("未知错误码默认视为终止性，不阻塞常驻 Worker", async () => {
    const record = {
      id: "outbox-unknown",
      type: "event",
      createdAt: new Date().toISOString(),
      payload: {
        event: {
          agentRunId: "agent_run_1", loopRunId: "loop_run_1", loopNodeRunId: "loop_node_1",
          loopNodeAttemptId: "loop_attempt_1", attemptNo: 1, leaseGeneration: 1, sequence: 1,
          eventType: "worker.stage.completed", occurredAt: new Date().toISOString(), payloadSummary: {},
        },
      },
    };
    const acknowledge = vi.fn().mockResolvedValue(undefined);
    const claim = vi.fn().mockResolvedValue({ assignment: null });
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim,
        reportEvent: vi.fn().mockRejectedValue(Object.assign(new Error("weird"), { code: "some_future_error_code" })),
        reportResult: vi.fn(),
        heartbeat: vi.fn(),
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([record]), acknowledge },
      prepareWorktree: vi.fn(),
      appServer: vi.fn(),
    });

    await runtime.tick();

    expect(acknowledge).toHaveBeenCalledWith(["outbox-unknown"]);
    expect(claim).toHaveBeenCalled();
  });

  it("网络类可恢复错误保留记录并阻塞本轮认领", async () => {
    const record = {
      id: "outbox-network",
      type: "event",
      createdAt: new Date().toISOString(),
      payload: {
        event: {
          agentRunId: "agent_run_1", loopRunId: "loop_run_1", loopNodeRunId: "loop_node_1",
          loopNodeAttemptId: "loop_attempt_1", attemptNo: 1, leaseGeneration: 1, sequence: 1,
          eventType: "worker.stage.completed", occurredAt: new Date().toISOString(), payloadSummary: {},
        },
      },
    };
    const acknowledge = vi.fn().mockResolvedValue(undefined);
    const claim = vi.fn().mockResolvedValue({ assignment: null });
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim,
        reportEvent: vi.fn().mockRejectedValue(Object.assign(new Error("down"), { code: "ECONNREFUSED" })),
        reportResult: vi.fn(),
        heartbeat: vi.fn(),
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([record]), acknowledge },
      prepareWorktree: vi.fn(),
      appServer: vi.fn(),
    });

    await runtime.tick();

    // 可恢复错误：保留证据，不认领新任务，等下一轮重试。
    expect(acknowledge).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });

  it("reports registering until the platform has issued a Worker session", async () => {
    let completeRegistration: ((session: { poolId: string; sessionToken: string }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockImplementation(() => new Promise((resolve) => { completeRegistration = resolve; })),
        claim: vi.fn().mockResolvedValue({ assignment: null }),
        reportEvent: vi.fn(), reportResult: vi.fn(), heartbeat: vi.fn(),
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree: vi.fn(), appServer: vi.fn(),
    });

    const tick = runtime.tick();
    await vi.waitFor(() => expect(runtime.state()).toBe("registering"));
    completeRegistration?.({ poolId: "a".repeat(32), sessionToken: "htwps_session" });
    await tick;

    expect(runtime.state()).toBe("idle");
  });

  it("executes a claimed assignment from its immutable snapshot and reports a redacted lifecycle", async () => {
    const register = vi.fn().mockResolvedValue({
      poolId: "a".repeat(32),
      sessionToken: "htwps_session",
    });
    const reportEvent = vi.fn().mockResolvedValue(undefined);
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const prepareWorktree = vi.fn().mockResolvedValue({
      ...deliveredWorktree,
      gitEnvironment: {
        GIT_ASKPASS: "/state/git-askpass.sh",
        GIT_TERMINAL_PROMPT: "0",
        HT_GIT_USERNAME: "worker-user",
        HT_GIT_TOKEN: "git-token-value",
      },
    });
    const start = vi.fn().mockResolvedValue(undefined);
    const request = vi.fn()
      .mockResolvedValueOnce({ thread: { id: "thread_1" } })
      .mockResolvedValueOnce({ turn: { id: "turn_1" } });
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const subscribe = vi.fn().mockImplementation((listener) => {
      onNotification = listener;
      return () => undefined;
    });
    const outbox = {
      enqueue: vi.fn().mockResolvedValue(undefined),
      read: vi.fn().mockResolvedValue([]),
      acknowledge: vi.fn().mockResolvedValue(undefined),
    };
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "worker-1",
        capabilities: { gpu: true },
        requestedConcurrency: 1,
        stateDirectory: "/state",
      },
      api: {
        register,
        claim: vi.fn().mockResolvedValue({ assignment }),
        reportEvent,
        reportResult,
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox,
      prepareWorktree,
      appServer: () => ({ start, request, subscribe, stop: vi.fn().mockResolvedValue(undefined) }),
      now: () => new Date("2026-08-24T08:00:00.000Z"),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "item/agentMessage/delta", params: { delta: "git-token-value" } });
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: { changed: true } } } });
    await runtime.drain();
    await execution;

    expect(prepareWorktree).toHaveBeenCalledWith({
      agentRunId: "agent_run_1",
      repository: assignment.executionSnapshot.repository,
      workspaceKey: assignment.loopRunId,
      assertActive: expect.any(Function),
      onLockAcquired: expect.any(Function),
    });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      endpoint: "https://configured.example.com/v1",
      apiKey: "configured-key",
      model: "configured-model",
      reasoningEffort: "high",
      sessionId: "agent_run_1",
      cwd: "/state/worktrees/agent_run_1",
      gitEnvironment: expect.objectContaining({
        GIT_ASKPASS: "/state/git-askpass.sh",
        GIT_TERMINAL_PROMPT: "0",
        HT_GIT_TOKEN: "git-token-value",
      }),
    }));
    expect(request).toHaveBeenCalledWith("thread/start", expect.objectContaining({
      cwd: "/state/worktrees/agent_run_1",
      model: "configured-model",
      sandbox: "danger-full-access",
    }));
    expect(request).toHaveBeenCalledWith("turn/start", expect.objectContaining({
      threadId: "thread_1",
      sandboxPolicy: { type: "dangerFullAccess" },
      approvalPolicy: "never",
    }));
    expect(JSON.stringify(request.mock.calls.find(([method]) => method === "turn/start")?.[1]))
      .toContain('\\"loopNodeAttemptId\\":\\"loop_attempt_1\\"');
    expect(reportEvent).toHaveBeenCalledWith(expect.objectContaining({ sessionToken: "htwps_session" }), expect.objectContaining({ eventType: "worker.stage.started" }));
    // Execution-phase events are interleaved with the lifecycle events; assert
    // the lifecycle order on its own so the durable phase mirroring added for
    // the Loop page does not make this contract brittle.
    expect(lifecycleEventTypes(reportEvent)).toEqual([
      "worker.assignment.claimed",
      "worker.stage.started",
      "worker.app_server.started",
      "worker.stage.completed",
      "worker.cleanup.started",
      "worker.cleanup.completed",
    ]);
    expect(reportEvent.mock.calls.map(([, event]) => event.sequence)).toEqual(
      reportEvent.mock.calls.map((_, index) => index + 1),
    );
    expect(reportResult).toHaveBeenCalledWith(expect.objectContaining({ sessionToken: "htwps_session" }), expect.objectContaining({
      agentRunId: "agent_run_1",
      result: expect.objectContaining({
        outcome: "success",
        output: expect.objectContaining({
          appServer: { changed: true },
          delivery: expect.objectContaining({
            required: true,
            evidence: expect.objectContaining({ changedFiles: ["apps/web/src/app/page.tsx"] }),
          }),
        }),
      }),
    }));
    expect(JSON.stringify(outbox.enqueue.mock.calls)).not.toContain("configured-key");
    expect(JSON.stringify(reportEvent.mock.calls)).not.toContain("git-token-value");
  });

  it.each(["deepseek", "claude"] as const)(
    "routes a %s assignment through its harness without starting app-server",
    async (provider) => {
      const register = vi.fn().mockResolvedValue({
        poolId: "a".repeat(32),
        sessionToken: "htwps_session",
      });
      const reportEvent = vi.fn().mockResolvedValue(undefined);
      const reportResult = vi.fn().mockResolvedValue(undefined);
      const prepareWorktree = vi.fn().mockResolvedValue(deliveredWorktree);
      const appServer = vi.fn();
      const turnPrompts: string[] = [];
      const providerHarness = vi.fn().mockResolvedValue({
        start: vi.fn().mockResolvedValue(undefined),
        runTurn: async function* (input: { prompt: string }) {
          turnPrompts.push(input.prompt);
          yield { type: "run.started" as const, providerSessionId: `${provider}_session_1` };
          yield { type: "agent.message.completed" as const, text: "provider output" };
          yield { type: "run.completed" as const, result: { changed: true } };
        },
        stop: vi.fn().mockResolvedValue(undefined),
      });
      const runtime = createWorkerRuntime({
        config: {
          instanceId: "worker-1",
          capabilities: {},
          requestedConcurrency: 1,
          stateDirectory: "/state",
        },
        api: {
          register,
          claim: vi.fn().mockResolvedValue({ assignment: { ...cloneAssignment(provider), inputSnapshot: { communicationLanguage: "en-us" } } }),
          reportEvent,
          reportResult,
          heartbeat: vi.fn().mockResolvedValue(undefined),
        },
        outbox: {
          enqueue: vi.fn().mockResolvedValue(undefined),
          read: vi.fn().mockResolvedValue([]),
          acknowledge: vi.fn().mockResolvedValue(undefined),
        },
        prepareWorktree,
        appServer,
        providerHarness,
        now: () => new Date("2026-08-24T08:00:00.000Z"),
      } as never);

      await runtime.tick();
      await runtime.drain();

      expect(turnPrompts[0]).toContain("交流语言：English (en-US)");
      expect(turnPrompts[0]).toContain('"loopNodeAttemptId":"loop_attempt_1"');
      expect(turnPrompts[0]).toContain('"agentRunId":"agent_run_1"');
      expect(appServer).not.toHaveBeenCalled();
      expect(providerHarness).toHaveBeenCalledWith(provider, expect.objectContaining({
        cwd: "/state/worktrees/agent_run_1",
        model: "configured-model",
      }));
      expect(reportResult).toHaveBeenCalledWith(expect.objectContaining({ sessionToken: "htwps_session" }), expect.objectContaining({
        result: expect.objectContaining({
          outcome: "success",
          output: expect.objectContaining({
            provider: { changed: true },
            delivery: expect.objectContaining({ required: true }),
          }),
        }),
      }));
    },
  );

  it("fails closed when the selected non-Codex harness is unavailable", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const appServer = vi.fn();
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "worker-1",
        capabilities: {},
        requestedConcurrency: 1,
        stateDirectory: "/state",
      },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: cloneAssignment("deepseek") }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult,
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: {
        enqueue: vi.fn().mockResolvedValue(undefined),
        read: vi.fn().mockResolvedValue([]),
        acknowledge: vi.fn().mockResolvedValue(undefined),
      },
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer,
      providerHarness: vi.fn().mockResolvedValue(null),
    } as never);

    await runtime.tick();
    await runtime.drain();

    expect(appServer).not.toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "failure",
        failure: expect.objectContaining({ code: "provider_unavailable" }),
      }),
    }));
  });

  it.each(["deepseek", "claude"] as const)(
    "keeps the %s harness attached to its provider turn for a Loop live session",
    async (provider) => {
      const assignment = {
        ...cloneAssignment(provider),
        liveSession: {
          sessionId: "d".repeat(32),
          relayUrl: "wss://www.humanthread.cn/live-session/execution",
          authorization: "lst1.payload.signature",
          initialCols: 120,
          initialRows: 36,
        },
      };
      const reportEvent = vi.fn().mockResolvedValue(undefined);
      const reportResult = vi.fn().mockResolvedValue(undefined);
      const openSession = vi.fn().mockResolvedValue({
        providerSessionId: `${provider}_session_1`,
        send: vi.fn().mockResolvedValue(undefined),
        events: async function* () {
          yield {
            type: "run.started" as const,
            providerSessionId: `${provider}_session_1`,
            providerTransport: provider === "deepseek" ? "deepseek_acp" as const : "claude_sdk" as const,
          };
          yield { type: "agent.message.completed" as const, text: "live output" };
          yield { type: "run.completed" as const, result: { changed: true } };
        },
        cancel: vi.fn().mockResolvedValue(undefined),
      });
      const providerHarness = vi.fn().mockResolvedValue({
        start: vi.fn().mockResolvedValue(undefined),
        runTurn: vi.fn(),
        openSession,
        stop: vi.fn().mockResolvedValue(undefined),
      });
      const runtime = createWorkerRuntime({
        config: {
          instanceId: "worker-1",
          capabilities: {},
          requestedConcurrency: 1,
          stateDirectory: "/state",
        },
        api: {
          register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
          claim: vi.fn().mockResolvedValue({ assignment }),
          reportEvent,
          reportResult,
          heartbeat: vi.fn().mockResolvedValue(undefined),
        },
        outbox: {
          enqueue: vi.fn().mockResolvedValue(undefined),
          read: vi.fn().mockResolvedValue([]),
          acknowledge: vi.fn().mockResolvedValue(undefined),
        },
        prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
        appServer: vi.fn(),
        providerHarness,
        createLiveSessionConnector: vi.fn(() => ({
          start: vi.fn().mockResolvedValue(undefined),
          heartbeat: vi.fn().mockResolvedValue(undefined),
          publish: vi.fn().mockResolvedValue(undefined),
          publishPhase: vi.fn().mockResolvedValue(undefined),
          attachInputHandlers: vi.fn(),
          attachReplayHandler: vi.fn(),
          attachPageProxyHandler: vi.fn(),
          attachPageCallbackHandler: vi.fn(),
          attachPageRegisterHandler: vi.fn(),
          publishReplayChunk: vi.fn(),
          publishReplayState: vi.fn(),
          publishPageCallback: vi.fn(),
          publishPageCallbackAck: vi.fn(),
          close: vi.fn().mockResolvedValue(undefined),
          state: vi.fn(() => "online" as const),
        })),
        liveSessionJournal: {
          append: vi.fn().mockResolvedValue({ sequence: 1 }),
        },
      } as never);

      await runtime.tick();
      await runtime.drain();

      expect(providerHarness).toHaveBeenCalledWith(provider, expect.any(Object));
      expect(openSession).toHaveBeenCalledOnce();
      expect(lifecycleEventTypes(reportEvent)).toEqual(expect.arrayContaining([
        "run.started",
        "agent.message.completed",
      ]));
      expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        result: expect.objectContaining({
          outcome: "success",
          output: expect.objectContaining({
            provider: { changed: true },
          }),
        }),
      }));
    },
  );

  it("resumes a non-Codex turn with the checkpoint provider session id", async () => {
    const runTurn = vi.fn().mockImplementation(() => (async function* () {
      yield { type: "run.started", providerSessionId: "resumed_session_1", providerTransport: "claude_sdk" };
      yield { type: "run.completed", result: { changed: true } };
    })());
    const harness = {
      start: vi.fn().mockResolvedValue(undefined),
      runTurn,
      stop: vi.fn().mockResolvedValue(undefined),
    };
    const resumeAssignment = cloneAssignment("claude");
    Object.assign(resumeAssignment, {
      checkpointSnapshot: {
        providerSessionId: "claude_session_before_interrupt",
        provider: { transport: "claude_sdk", threadId: "claude_thread_before_interrupt" },
        node: { outputSchema: { type: "object", required: ["changed"] } },
      },
    });
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "worker-1",
        capabilities: {},
        requestedConcurrency: 1,
        stateDirectory: "/state",
      },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: resumeAssignment }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult: vi.fn().mockResolvedValue(undefined),
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: {
        enqueue: vi.fn().mockResolvedValue(undefined),
        read: vi.fn().mockResolvedValue([]),
        acknowledge: vi.fn().mockResolvedValue(undefined),
      },
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: vi.fn(),
      providerHarness: vi.fn().mockResolvedValue(harness),
    } as never);

    await runtime.tick();
    await runtime.drain();

    expect(runTurn).toHaveBeenCalledWith(expect.objectContaining({
      resumeSessionId: "claude_thread_before_interrupt",
      structuredOutputSchema: { type: "object", required: ["changed"] },
    }));
  });

  it("fails closed instead of resuming a checkpoint from another provider transport", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const providerHarness = vi.fn();
    const resumeAssignment = cloneAssignment("deepseek");
    Object.assign(resumeAssignment, {
      checkpointSnapshot: {
        providerSessionId: "claude_session_before_interrupt",
        provider: { transport: "claude_sdk", threadId: "claude_thread_before_interrupt" },
      },
    });
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "worker-1",
        capabilities: {},
        requestedConcurrency: 1,
        stateDirectory: "/state",
      },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: resumeAssignment }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult,
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: {
        enqueue: vi.fn().mockResolvedValue(undefined),
        read: vi.fn().mockResolvedValue([]),
        acknowledge: vi.fn().mockResolvedValue(undefined),
      },
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: vi.fn(),
      providerHarness,
    } as never);

    await runtime.tick();
    await runtime.drain();

    expect(providerHarness).not.toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "failure",
        failure: expect.objectContaining({ code: "provider_resume_transport_mismatch" }),
      }),
    }));
  });

  it("passes project MCP servers to Codex and reports only non-sensitive server metadata", async () => {
    const reportEvent = vi.fn().mockResolvedValue(undefined);
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const start = vi.fn().mockResolvedValue(undefined);
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const mcpAssignment: LinuxWorkerAssignment = {
      ...assignment,
      executionCredentials: {
        ...assignment.executionCredentials,
        environment: {
          HT_MCP_LENS_TOKEN: "mcp-secret-value",
          HT_MCP_LENS_TENANT: "mcp-tenant-value",
        },
      },
      projectMcp: {
        servers: [
          {
            id: "a".repeat(32),
            name: "lens",
            transport: "streamable_http",
            url: "http://lens.internal/mcp",
            authMode: "bearer",
            bearerTokenEnvVar: "HT_MCP_LENS_TOKEN",
            headerEnvVars: { "X-Tenant": "HT_MCP_LENS_TENANT" },
            startupTimeoutSec: 30,
            toolTimeoutSec: 300,
            enabledTools: [],
            disabledTools: [],
          },
          {
            id: "b".repeat(32),
            name: "local-tools",
            transport: "stdio",
            command: "/usr/local/bin/lens-mcp",
            args: ["--stdio"],
            envRefs: ["HT_MCP_LENS_TOKEN"],
            startupTimeoutSec: 30,
            toolTimeoutSec: 300,
            enabledTools: [],
            disabledTools: [],
          },
        ],
      },
    };
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: mcpAssignment }),
        reportEvent,
        reportResult,
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: () => ({
        start,
        request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
      now: () => new Date("2026-08-24T08:00:00.000Z"),
    });

    await runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: { message: "mcp-secret-value" } } } });
    await runtime.drain();

    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      projectMcpServers: mcpAssignment.projectMcp?.servers,
      runtimeEnvironment: {
        HT_MCP_LENS_TOKEN: "mcp-secret-value",
        HT_MCP_LENS_TENANT: "mcp-tenant-value",
      },
    }));
    const configured = reportEvent.mock.calls
      .map(([, event]) => event as { eventType: string; payloadSummary: unknown })
      .find((event) => event.eventType === "worker.mcp.configured");
    expect(configured?.payloadSummary).toEqual({
      serverIds: ["a".repeat(32), "b".repeat(32)],
      count: 2,
      transportKinds: ["streamable_http", "stdio"],
    });
    expect(JSON.stringify(reportEvent.mock.calls)).not.toContain("mcp-secret-value");
    expect(JSON.stringify(reportEvent.mock.calls)).not.toContain("mcp-tenant-value");
    expect(JSON.stringify(reportResult.mock.calls)).not.toContain("mcp-secret-value");
    expect(JSON.stringify(reportResult.mock.calls)).not.toContain("mcp-tenant-value");
  });

  it("does not persist raw app-server notifications", async () => {
    const reportEvent = vi.fn().mockResolvedValue(undefined);
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment }),
        reportEvent,
        reportResult: vi.fn().mockResolvedValue(undefined),
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined),
        request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "item/agentMessage/delta", params: { delta: "one token" } });
    onNotification?.({ method: "item/commandExecution/outputDelta", params: { delta: "more output" } });
    onNotification?.({ method: "item/agentMessage/completed", params: { message: "final message" } });
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();
    await execution;

    expect(lifecycleEventTypes(reportEvent)).toEqual([
      "worker.assignment.claimed",
      "worker.stage.started",
      "worker.app_server.started",
      "worker.stage.completed",
      "worker.cleanup.started",
      "worker.cleanup.completed",
    ]);
  });

  it("requests only Git credentials before preparing Git and keeps their values out of durable events", async () => {
    const reportEvent = vi.fn().mockResolvedValue(undefined);
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const requestCredentials = vi.fn().mockImplementation(async (
      _session: unknown,
      requirements: readonly { name: string; purpose: string; version: number }[],
    ) => requirements.map((requirement) => requirement.name === "GIT_TOKEN"
      ? { name: "GIT_TOKEN", value: "runtime-git-secret", version: requirement.version }
      : { name: requirement.name, value: "runtime-db-secret", version: requirement.version }));
    const prepareWorktree = vi.fn().mockResolvedValue("/state/worktree");
    const appServerStart = vi.fn().mockResolvedValue(undefined);
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => { releaseTurn = resolve; });
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          credentialRequirements: [
            { name: "GIT_TOKEN", purpose: "git", version: 3 },
            { name: "DB_PASSWORD", purpose: "database", version: 2 },
          ],
          executionSnapshot: { ...assignment.executionSnapshot, deliveryPolicy: { requireGitDelivery: false } },
        } }),
        requestCredentials,
        reportEvent,
        reportResult,
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree,
      appServer: () => ({
        start: appServerStart, request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => {
          onNotification = listener;
          void turnGate.then(() => listener({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } }));
          return () => undefined;
        }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));

    expect(requestCredentials).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ sessionToken: "htwps_session" }),
      [{ name: "GIT_TOKEN", purpose: "git", version: 3 }],
    );
    expect(prepareWorktree).toHaveBeenCalledWith(expect.objectContaining({
      environment: {
        GIT_TOKEN: "runtime-git-secret",
      },
    }));
    // Non-Git purposes are not hydrated at claim time; they are requested only
    // immediately before the Agent starts.
    expect(requestCredentials).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ sessionToken: "htwps_session" }),
      [{ name: "DB_PASSWORD", purpose: "database", version: 2 }],
    );
    expect(requestCredentials.mock.invocationCallOrder[0]).toBeLessThan(prepareWorktree.mock.invocationCallOrder[0]!);
    expect(prepareWorktree.mock.invocationCallOrder[0]).toBeLessThan(requestCredentials.mock.invocationCallOrder[1]!);
    expect(requestCredentials.mock.invocationCallOrder[1]).toBeLessThan(appServerStart.mock.invocationCallOrder[0]!);
    expect(appServerStart).toHaveBeenCalledWith(expect.objectContaining({
      runtimeEnvironment: expect.objectContaining({
        GIT_TOKEN: "runtime-git-secret",
        DB_PASSWORD: "runtime-db-secret",
      }),
    }));
    expect(JSON.stringify(reportEvent.mock.calls)).not.toContain("runtime-git-secret");
    expect(JSON.stringify(reportEvent.mock.calls)).not.toContain("runtime-db-secret");

    releaseTurn();
    await runtime.drain();
    await execution;
    expect(JSON.stringify(reportResult.mock.calls)).not.toContain("runtime-git-secret");
    expect(JSON.stringify(reportResult.mock.calls)).not.toContain("runtime-db-secret");
  });

  it("fails closed before starting the Agent when the gateway rejects a non-Git credential request", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const appServerStart = vi.fn().mockResolvedValue(undefined);
    const requestCredentials = vi.fn().mockImplementation(async (
      _session: unknown,
      requirements: readonly { name: string; purpose: string; version: number }[],
    ) => {
      if (requirements.some((requirement) => requirement.purpose !== "git")) {
        const error = new Error("credential is no longer available") as Error & { code: string };
        error.code = "credential_unavailable";
        throw error;
      }
      return requirements.map((requirement) => ({
        name: requirement.name,
        value: "runtime-git-secret",
        version: requirement.version,
      }));
    });
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          credentialRequirements: [
            { name: "GIT_TOKEN", purpose: "git", version: 3 },
            { name: "DB_PASSWORD", purpose: "database", version: 2 },
          ],
          executionSnapshot: { ...assignment.executionSnapshot, deliveryPolicy: { requireGitDelivery: false } },
        } }),
        requestCredentials,
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult,
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue("/state/worktree"),
      appServer: () => ({
        start: appServerStart,
        request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockReturnValue(() => undefined),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    await runtime.tick();
    await runtime.drain();

    expect(appServerStart).not.toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "failure",
        output: expect.objectContaining({ errorCode: "credential_unavailable" }),
      }),
    }));
  });

  it("ignores a transient app-server error notification and waits for the retried turn to complete", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          executionSnapshot: { ...assignment.executionSnapshot, deliveryPolicy: { requireGitDelivery: false } },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue("/state/worktree"),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined), request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    // Codex emits this notification for a retryable stream disconnect and then
    // keeps retrying the same turn. The Worker must not treat it as terminal.
    onNotification?.({
      method: "error",
      params: {
        willRetry: true,
        error: { message: "stream disconnected before completion: Upstream service temporarily unavailable" },
      },
    });
    await Promise.resolve();
    expect(reportResult).not.toHaveBeenCalled();
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: { recovered: true } } } });
    await runtime.drain();
    await execution;

    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "success",
        output: expect.objectContaining({ appServer: { recovered: true } }),
      }),
    }));
  });

  it("treats an app-server error notification with willRetry=false as terminal", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          executionSnapshot: { ...assignment.executionSnapshot, deliveryPolicy: { requireGitDelivery: false } },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue("/state/worktree"),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined), request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({
      method: "error",
      params: { willRetry: false, error: { code: "invalid_request", message: "upstream rejected the request" } },
    });
    await runtime.drain();
    await execution;

    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "failure",
        output: expect.objectContaining({ errorCode: "provider_error" }),
      }),
    }));
  });

  it("persists the completed assistant message when turn completion has no result", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          executionSnapshot: { ...assignment.executionSnapshot, deliveryPolicy: { requireGitDelivery: false } },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue("/state/worktree"),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined), request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "item/agentMessage/completed", params: { message: "需求摘要与验收标准" } });
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: null } } });
    await runtime.drain();
    await execution;

    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "success",
        output: expect.objectContaining({ appServer: "需求摘要与验收标准" }),
      }),
    }));
  });

  it("captures the final assistant message from app-server v2 item events", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          executionSnapshot: { ...assignment.executionSnapshot, deliveryPolicy: { requireGitDelivery: false } },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue("/state/worktree"),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined), request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "item/agentMessage/delta", params: { delta: "已完" } });
    onNotification?.({ method: "item/agentMessage/delta", params: { delta: "成准备" } });
    onNotification?.({ method: "item/completed", params: { item: { type: "agentMessage", text: "已完成准备" } } });
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: null } } });
    await runtime.drain();
    await execution;

    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "success",
        output: expect.objectContaining({ appServer: "已完成准备" }),
      }),
    }));
  });

  it("falls back to streamed assistant deltas when the completed item is missing", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          executionSnapshot: { ...assignment.executionSnapshot, deliveryPolicy: { requireGitDelivery: false } },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue("/state/worktree"),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined), request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "item/agentMessage/delta", params: { delta: "流式" } });
    onNotification?.({ method: "item/agentMessage/delta", params: { delta: "消息" } });
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: null } } });
    await runtime.drain();
    await execution;

    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "success",
        output: expect.objectContaining({ appServer: "流式消息" }),
      }),
    }));
  });

  it("fails a completed turn that provides neither a result nor a final assistant message", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          executionSnapshot: { ...assignment.executionSnapshot, deliveryPolicy: { requireGitDelivery: false } },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue("/state/worktree"),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined), request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: null } } });
    await runtime.drain();
    await execution;

    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "failure",
        output: expect.objectContaining({ errorCode: "empty_terminal_result" }),
      }),
    }));
  });

  it("blocks a required Stage Package before starting the provider when its manifest is missing", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const providerHarness = vi.fn().mockResolvedValue({
      start: vi.fn().mockResolvedValue(undefined),
      runTurn: async function* () { yield { type: "run.completed", result: { status: "SUCCESS" } }; },
      stop: vi.fn().mockResolvedValue(undefined),
    });
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...cloneAssignment("claude"),
          stagePackageRequired: true,
          stageRef: { loopDefinitionId: "loop_1", loopVersionId: "version_1", nodeId: "freeze", subloopId: "freeze" },
          executionSnapshot: { ...cloneAssignment("claude").executionSnapshot, deliveryPolicy: { requireGitDelivery: false } },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue("/nonexistent-humanthread-stage-package"),
      appServer: vi.fn(), providerHarness,
    } as never);

    await runtime.tick(); await runtime.drain();

    expect(providerHarness).not.toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({ outcome: "failure", failure: expect.objectContaining({ code: "stage_package_missing" }) }),
    }));
  });

  it("does not mark repeated prose successful after bounded repair when the frozen node requires structured output", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const request = vi.fn().mockResolvedValue({ thread: { id: "thread_1" } });
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          node: {
            type: "agent_action",
            key: "freeze_chapter",
            outputSchema: {
              type: "object",
              additionalProperties: false,
              required: ["execId", "status", "issueType", "summary", "confidence", "evidence", "artifacts", "checkpoint"],
            },
          },
          executionSnapshot: { ...assignment.executionSnapshot, deliveryPolicy: { requireGitDelivery: false } },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue("/state/worktree"),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined), request,
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "item/agentMessage/completed", params: { message: "入口核验已经完成，下一步会冻结章节。" } });
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await vi.waitFor(() => expect(request.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(2));
    onNotification?.({ method: "item/agentMessage/completed", params: { message: "仍然只有说明，没有最终结果。" } });
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();
    await execution;

    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "failure",
        failure: expect.objectContaining({ code: "stage_result_invalid" }),
      }),
    }));
  });

  it.each(["recovers", "repeats", "other-thread", "other-turn", "unrelated-tool", "cancelled", "steer-error"].flatMap((scenario) => ["checklist", "goal"].map((toolKind) => ({ scenario, toolKind }))))("bounds failed management tool calls on the active turn ($toolKind/$scenario)", async ({ scenario, toolKind }) => {
    let notify: ((event: { method: string; params: unknown }) => void) | undefined;
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const reportEvent = vi.fn().mockResolvedValue(undefined);
    const stop = vi.fn().mockResolvedValue(undefined);
    let revoked = false;
    const request = vi.fn(async (method: string, _params?: unknown) => {
      if (method === "turn/steer" && scenario === "steer-error") throw new Error("steer rejected");
      if (method === "thread/start") return { thread: { id: "thread_tools" } };
      if (method === "turn/start") return { turn: { id: "turn_tools" } };
      return {};
    });
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state", heartbeatIntervalMs: 5 },
      api: { register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "test" }),
        claim: vi.fn().mockResolvedValue({ assignment }), reportEvent, reportResult, heartbeat: vi.fn(async () => { if (revoked) throw Object.assign(new Error("执行已撤销"), { code: "stale_lease" }); }) },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: () => ({ start: vi.fn(), request, subscribe: (listener) => { notify = listener; return () => undefined; }, stop }),
    });
    await runtime.tick();
    await vi.waitFor(() => expect(request.mock.calls.some(([m]) => m === "turn/start")).toBe(true));
    const output = (id: string) => notify?.({ method: "rawResponseItem/completed", params: {
      threadId: scenario === "other-thread" ? "thread_foreign" : "thread_tools",
      turnId: scenario === "other-turn" ? "turn_foreign" : "turn_tools",
      item: { type: "function_call_output", call_id: id, output: toolKind === "goal" ? (scenario === "unrelated-tool" ? "an unrelated business validation failure" : "cannot update goal because this thread has no goal") : "unsupported call: " + (scenario === "unrelated-tool" ? "exec_command" : "update_runtime_checklist") },
    } });
    output("call_1"); output("call_1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (scenario === "repeats") { output("call_2"); output("call_3"); }
    else if (scenario === "cancelled") {
      revoked = true;
      await vi.waitFor(() => expect(stop).toHaveBeenCalled());
      output("call_after_revoke");
    }
    else notify?.({ method: "turn/completed", params: { turn: { id: "turn_tools", status: "completed", result: {} } } });
    // Cleanup also makes a missing guard fail deterministically instead of timing out.
    if (scenario === "repeats") {
      await new Promise((resolve) => setTimeout(resolve, 0));
      notify?.({ method: "turn/completed", params: { turn: { id: "turn_tools", status: "completed", result: {} } } });
    }
    await runtime.drain();
    expect(request.mock.calls.find(([m]) => m === "thread/start")?.[1]).toMatchObject({ experimentalRawEvents: true });
    const steers = request.mock.calls.filter(([m]) => m === "turn/steer");
    expect(steers).toHaveLength(["recovers", "repeats", "cancelled", "steer-error"].includes(scenario) ? 1 : 0);
    if (steers.length) {
      expect(steers[0]?.[1]).toMatchObject({ threadId: "thread_tools", expectedTurnId: "turn_tools" });
      if (toolKind === "goal") expect(JSON.stringify(steers[0]?.[1])).toContain("不要创建或更新 Goal");
    }
    if (scenario === "repeats") expect(reportResult.mock.calls[0]?.[1]).toMatchObject({
      result: { outcome: "failure", failure: { code: "provider_tool_loop" } },
    });
    else if (scenario === "steer-error" || scenario === "cancelled") expect(reportResult.mock.calls[0]?.[1]).toMatchObject({ result: { outcome: "failure", failure: { code: scenario === "cancelled" ? "stale_lease" : "provider_tool_loop" } } });
    else expect(reportResult.mock.calls[0]?.[1]).toMatchObject({ result: { outcome: "success" } });
    expect(stop).toHaveBeenCalled();
  });

  it("stops execution when a revoked Worker session cannot be refreshed", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const stop = vi.fn().mockResolvedValue(undefined);
    let registrationCount = 0;
    let revoked = false;
    let turnStarted = false;
    let finishTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => { finishTurn = resolve; });
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state", heartbeatIntervalMs: 5 },
      api: {
        register: vi.fn(async () => {
          registrationCount += 1;
          if (registrationCount > 1) {
            throw Object.assign(new Error("Worker registration was revoked"), { code: "worker_pool_unauthorized" });
          }
          return { poolId: "a".repeat(32), sessionToken: "test" };
        }),
        claim: vi.fn().mockResolvedValue({ assignment: cloneAssignment("claude") }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult,
        heartbeat: vi.fn(async () => {
          if (revoked) {
            throw Object.assign(new Error("Worker session was revoked"), { code: "worker_pool_unauthorized" });
          }
        }),
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: vi.fn(),
      providerHarness: async () => ({
        start: vi.fn().mockResolvedValue(undefined),
        stop,
        runTurn: async function* () {
          turnStarted = true;
          revoked = true;
          await turnGate;
          yield { type: "run.completed" as const, result: {} };
        },
      }),
    });

    await runtime.tick();
    await vi.waitFor(() => expect(turnStarted).toBe(true));
    await vi.waitFor(() => expect(stop).toHaveBeenCalled());
    finishTurn();
    await runtime.drain();

    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "failure",
        failure: expect.objectContaining({ code: "worker_pool_unauthorized" }),
      }),
    }));
  });

  it("continues the same Codex thread when the first turn only returns a checklist", async () => {
    let notify: ((event: { method: string; params: unknown }) => void) | undefined;
    let turns = 0;
    const checklist = '```json\n'+JSON.stringify({humanThreadChecklist:[{id:'inspect',title:'检查仓库',status:'not_started',evidenceRefs:[]}]})+'\n```';
    const request = vi.fn(async (method: string) => {
      if(method==='thread/start') return {thread:{id:'thread_checklist'}};
      if(method==='turn/start') {
        turns += 1;
        const current = turns;
        setTimeout(() => {
          notify?.({method:'item/agentMessage/completed',params:{message:current===1?checklist:'{"status":"SUCCESS"}'}});
          notify?.({method:'turn/completed',params:{turn:{id:'turn_'+current,status:'completed',result:current===1?checklist:{status:'SUCCESS'}}}});
        },0);
        return {turn:{id:'turn_'+current}};
      }
      return {};
    });
    const reportResult=vi.fn().mockResolvedValue(undefined);
    const runtime=createWorkerRuntime({
      config:{instanceId:'worker-1',capabilities:{},requestedConcurrency:1,stateDirectory:'/state'},
      api:{register:vi.fn().mockResolvedValue({poolId:'a'.repeat(32),sessionToken:'test'}),claim:vi.fn().mockResolvedValue({assignment}),reportEvent:vi.fn().mockResolvedValue(undefined),reportResult,heartbeat:vi.fn().mockResolvedValue(undefined)},
      outbox:{enqueue:vi.fn().mockResolvedValue(undefined),read:vi.fn().mockResolvedValue([]),acknowledge:vi.fn().mockResolvedValue(undefined)},
      prepareWorktree:vi.fn().mockResolvedValue(deliveredWorktree),
      appServer:()=>({start:vi.fn().mockResolvedValue(undefined),request,subscribe:(listener)=>{notify=listener;return ()=>undefined;},stop:vi.fn().mockResolvedValue(undefined)}),
    });
    await runtime.tick();await runtime.drain();
    expect(request.mock.calls.filter(([method])=>method==='turn/start')).toHaveLength(2);
    expect(reportResult).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({result:expect.objectContaining({outcome:'success'})}));
  });

  it.each(["initial-and-update", "update-first", "duplicate-update", "budget", "declared-failure", "conflicting-results", "duplicate-with-initial", "budget-with-initial", "valid-array"])("continues checklist updates on the same fenced assignment (%s)", async (scenario) => {
    let notify: ((event: { method: string; params: unknown }) => void) | undefined;
    const checklist = '```json\n'+JSON.stringify({humanThreadChecklist:[{id:'inspect',title:'检查仓库',status:'in_progress',evidenceRefs:[]}]})+'\n```';
    const update = (id: string) => '```json\n'+JSON.stringify({humanThreadChecklistUpdates:[{itemId:id,status:'succeeded',reason:null,evidenceRefs:[]}]})+'\n```';
    const failure = '```json\n'+JSON.stringify({execId:'audit',status:'FAILED',issueType:'AUDIT_REVISE',summary:'内容须修订',confidence:1,suggestedRoute:'write'})+'\n```';
    const outputs = scenario === 'initial-and-update' ? [checklist,update('inspect'),'{"status":"SUCCESS"}']
      : scenario === 'update-first' ? [update('inspect'),'{"status":"SUCCESS"}']
      : scenario === 'duplicate-update' ? [update('inspect'),update('inspect')]
      : scenario === 'declared-failure' ? [update('inspect')+'\n'+failure]
      : scenario === 'conflicting-results' ? [update('inspect')+'\n'+failure+'\n```json\n{"status":"SUCCESS"}\n```']
      : scenario === 'duplicate-with-initial' ? [update('inspect'),update('inspect')+'\n'+checklist]
      : scenario === 'budget-with-initial' ? ['one','two','three','four'].map((id)=>update(id)+'\n'+checklist)
      : scenario === 'valid-array' ? ['[{"status":"SUCCESS"}]']
      : ['one','two','three','four'].map(update);
    let turns=0;
    const request=vi.fn(async(method:string, _params?:unknown):Promise<unknown>=>{
      if(method==='thread/start')return {thread:{id:'thread_progress'}};
      if(method==='turn/start'){
        const current=++turns;
        setTimeout(()=>notify?.({method:'turn/completed',params:{turn:{id:'turn_'+current,status:'completed',result:outputs[current-1]??'{"status":"SUCCESS"}'}}}),0);
        return {turn:{id:'turn_'+current}};
      }
      return {};
    });
    const reportResult=vi.fn().mockResolvedValue(undefined);
    const prepareWorktree=vi.fn().mockResolvedValue(deliveredWorktree);
    const runtime=createWorkerRuntime({
      config:{instanceId:'worker-1',capabilities:{},requestedConcurrency:1,stateDirectory:'/state'},
      api:{register:vi.fn().mockResolvedValue({poolId:'a'.repeat(32),sessionToken:'test'}),claim:vi.fn().mockResolvedValue({assignment:{...assignment,node:{type:'agent_action',key:'audit',outputSchema:{type:'object',required:['status'],properties:{status:{const:'SUCCESS'}}}}}}),reportEvent:vi.fn().mockResolvedValue(undefined),reportResult,heartbeat:vi.fn().mockResolvedValue(undefined)},
      outbox:{enqueue:vi.fn(),read:vi.fn().mockResolvedValue([]),acknowledge:vi.fn()},prepareWorktree,
      appServer:()=>({start:vi.fn(),request,subscribe:(listener)=>{notify=listener;return ()=>undefined;},stop:vi.fn()}),
    });
    await runtime.tick();await runtime.drain();
    expect(turns).toBe(outputs.length);
    expect(prepareWorktree).toHaveBeenCalledTimes(1);
    const turnCalls=request.mock.calls.filter(([method])=>method==='turn/start');
    expect(turnCalls.map(([,params])=>(params as {threadId:string}).threadId)).toEqual(outputs.map(()=>'thread_progress'));
    expect(reportResult.mock.calls[0]?.[1]).toMatchObject({agentRunId:'agent_run_1',loopNodeAttemptId:'loop_attempt_1',leaseGeneration:2,result:scenario==='initial-and-update'||scenario==='update-first'?{outcome:'success'}:{outcome:'failure',failure:{code:scenario==='declared-failure'?'AUDIT_REVISE':'stage_result_invalid'}}});
  });

  it.each(["complete", "truncated", "schema-invalid", "checklist", "declared-failure"].flatMap(reply =>
    ["truncated", "mixed-checklist-fence"].map(format => ({ reply, format }))))("repairs Stage serialization once on the same thread ($format, $reply)", async ({ reply, format }) => {
    let notify: ((event: { method: string; params: unknown }) => void) | undefined;
    let turns = 0;
    const truncated = format === "truncated" ? '```json\n{"status":"SUCCESS","artifacts":["working/'
      : '{"humanThreadChecklistUpdates":[{"itemId":"inspect","status":"succeeded","evidenceRefs":[]}]}\n```\n\n{"execId":"stage-1","status":"SUCCESS","confidence":1}';
    const request = vi.fn(async (method: string, _params?: unknown): Promise<unknown> => {
      if (method === "thread/start") return { thread: { id: "thread_repair" } };
      if (method === "turn/start") {
        const current = ++turns;
        setTimeout(() => notify?.({ method: "turn/completed", params: { turn: {
          id: `turn_${current}`, status: "completed", result: current === 1 || reply === "truncated" ? truncated : reply === "schema-invalid" ? '{}' : reply === "checklist" ? '```json\n{"humanThreadChecklist":[{"id":"inspect","title":"检查","status":"not_started","evidenceRefs":[]}]}\n```' : reply === "declared-failure" ? '{"execId":"stage-1","status":"FAILED","issueType":"AUDIT_REVISE","summary":"必须修订","confidence":1,"suggestedRoute":"write"}' : '{"status":"SUCCESS"}',
        } } }), 0);
        return { turn: { id: `turn_${current}` } };
      }
      return {};
    });
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: { register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "test" }), claim: vi.fn().mockResolvedValue({ assignment: {
        ...assignment, node: { type: "agent_action", key: "plan", outputSchema: { type: "object", required: ["status"], properties: { status: { const: "SUCCESS" } } } },
      } }), reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined) },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: () => ({ start: vi.fn().mockResolvedValue(undefined), request, subscribe: (listener) => { notify = listener; return () => undefined; }, stop: vi.fn().mockResolvedValue(undefined) }),
    });
    await runtime.tick(); await runtime.drain();
    const turnCalls = request.mock.calls.filter(([method]) => method === "turn/start");
    expect(turnCalls).toHaveLength(2);
    expect(turnCalls.map(([, params]) => (params as { threadId: string }).threadId)).toEqual(["thread_repair", "thread_repair"]);
    expect(JSON.stringify(turnCalls[1])).toContain("不要重新规划");
    expect(reportResult.mock.calls[0]?.[1]).toMatchObject({
      agentRunId: "agent_run_1", loopNodeAttemptId: "loop_attempt_1", leaseGeneration: 2,
      result: reply !== "complete" ? { outcome: "failure", failure: { code: reply === "declared-failure" ? "AUDIT_REVISE" : "stage_result_invalid", ...(reply === "declared-failure" ? { suggestedRoute: "write" } : {}) } } : { outcome: "success" },
    });
  });

  it.each(["prose", "assistant-fallback", "empty"].flatMap(format =>
    ["complete", "declared-failure", "repeated-prose", "schema-invalid"].map(reply => ({ format, reply }))))("repairs a missing Stage result once on the same assignment ($format, $reply)", async ({ format, reply }) => {
    let notify: ((event: { method: string; params: unknown }) => void) | undefined;
    let turns = 0;
    const prose = "外部服务仍返回失败，当前阶段被阻断；我将据此写入真实的 FAILED 结果并保留恢复路由。";
    const request = vi.fn(async (method: string, _params?: unknown): Promise<unknown> => {
      if (method === "thread/start") return { thread: { id: "thread_missing_result" } };
      if (method === "turn/start") {
        const current = ++turns;
        setTimeout(() => {
          if (current === 1 && format === "assistant-fallback") {
            notify?.({ method: "item/agentMessage/completed", params: { message: prose } });
          }
          notify?.({ method: "turn/completed", params: { turn: {
            id: `turn_${current}`, status: "completed",
            result: current === 1 ? (format === "prose" ? prose : null)
              : reply === "complete" ? { status: "SUCCESS" }
              : reply === "declared-failure" ? { execId: "stage-1", status: "FAILED", issueType: "DEPENDENCY_UNAVAILABLE", summary: "外部服务未恢复", confidence: 1, suggestedRoute: "prepare" }
              : reply === "schema-invalid" ? {} : prose,
          } } });
        }, 0);
        return { turn: { id: `turn_${current}` } };
      }
      return {};
    });
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const prepareWorktree = vi.fn().mockResolvedValue(deliveredWorktree);
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: { register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "test" }), claim: vi.fn().mockResolvedValue({ assignment: {
        ...assignment, node: { type: "agent_action", key: "execute", outputSchema: { type: "object", required: ["status"], properties: { status: { const: "SUCCESS" } } } },
      } }), reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined) },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree,
      appServer: () => ({ start: vi.fn(), request, subscribe: (listener) => { notify = listener; return () => undefined; }, stop: vi.fn() }),
    });
    await runtime.tick(); await runtime.drain();
    const turnCalls = request.mock.calls.filter(([method]) => method === "turn/start");
    expect(turnCalls.map(([, params]) => (params as { threadId: string }).threadId)).toEqual(["thread_missing_result", "thread_missing_result"]);
    expect(request.mock.calls.filter(([method]) => method === "thread/start")).toHaveLength(1);
    expect(prepareWorktree).toHaveBeenCalledTimes(1);
    const repairPrompt = JSON.stringify(turnCalls[1]);
    expect(repairPrompt).toContain("不要调用工具");
    expect(repairPrompt).toContain("真实失败");
    expect(reportResult.mock.calls[0]?.[1]).toMatchObject({
      agentRunId: "agent_run_1", loopNodeAttemptId: "loop_attempt_1", leaseGeneration: 2,
      result: reply === "complete" ? { outcome: "success" } : { outcome: "failure", failure: {
        code: reply === "declared-failure" ? "DEPENDENCY_UNAVAILABLE" : "stage_result_invalid",
        ...(reply === "declared-failure" ? { suggestedRoute: "prepare" } : {}),
      } },
    });
  });

  it.each([
    { name: "schema-free prose", schema: false, output: "操作完成，等待后续处理。", outcome: "success" },
    { name: "object", schema: true, output: {}, outcome: "failure" },
    { name: "JSON object", schema: true, output: '{}', outcome: "failure" },
    { name: "JSON array", schema: true, output: '[{"status":"SUCCESS"}]', outcome: "failure" },
    { name: "fenced object", schema: true, output: '```json\n{"summary":"缺少状态"}\n```', outcome: "failure" },
    { name: "unknown status", schema: true, output: '说明\n```json\n{"status":"UNRECOGNIZED"}\n```', outcome: "failure" },
  ])("does not repair an existing JSON result or schema-free output ($name)", async ({ schema, output, outcome }) => {
    let notify: ((event: { method: string; params: unknown }) => void) | undefined;
    let turns = 0;
    const request = vi.fn(async (method: string): Promise<unknown> => {
      if (method === "thread/start") return { thread: { id: "thread_no_repair" } };
      if (method === "turn/start") {
        const current = ++turns;
        setTimeout(() => notify?.({ method: "turn/completed", params: { turn: { id: `turn_${current}`, status: "completed", result: output } } }), 0);
        return { turn: { id: `turn_${current}` } };
      }
      return {};
    });
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: { register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "test" }), claim: vi.fn().mockResolvedValue({ assignment: {
        ...assignment, ...(schema ? { node: { type: "agent_action", key: "execute", outputSchema: { type: "object", required: ["status"], properties: { status: { const: "SUCCESS" } } } } } : {}),
      } }), reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined) },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: () => ({ start: vi.fn(), request, subscribe: (listener) => { notify = listener; return () => undefined; }, stop: vi.fn() }),
    });
    await runtime.tick(); await runtime.drain();
    expect(turns).toBe(1);
    expect(reportResult.mock.calls[0]?.[1]).toMatchObject({ result: {
      outcome, ...(outcome === "failure" ? { failure: { code: "stage_result_invalid" } } : {}),
    } });
  });

  it("does not treat assistant JSON as an authoritative runtime checklist", async () => {
    const reportEvent = vi.fn().mockResolvedValue(undefined);
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const request = vi.fn().mockResolvedValue({ thread: { id: "thread_1" } });
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment }), reportEvent,
        reportResult: vi.fn().mockResolvedValue(undefined), heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined), request,
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });
    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    const message = "```json\n" + JSON.stringify({ humanThreadChecklist: [{ id: "inspect", title: "Inspect", status: "not_started", evidenceRefs: [] }] }) + "\n```";
    onNotification?.({ method: "item/agentMessage/delta", params: { delta: message } });
    onNotification?.({ method: "item/agentMessage/completed", params: { message } });
    onNotification?.({ method: "item/agentMessage/completed", params: { message } });
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await vi.waitFor(() => expect(request.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(2));
    // The first terminal only carries a checklist; finish the bounded
    // continuation with the same checklist to exercise normal failure handling.
    onNotification?.({ method: "item/agentMessage/completed", params: { message } });
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();
    await execution;
    expect(reportEvent.mock.calls.map(([, event]) => event.eventType)).not.toContain("loop.checklist.created");
  });

  it("attaches a LiveSession only after the Codex thread exists", async () => {
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const onLiveSession = vi.fn().mockResolvedValue({ close: vi.fn().mockResolvedValue(undefined) });
    const request = vi.fn()
      .mockResolvedValueOnce({ thread: { id: "thread_live_1" } })
      .mockResolvedValueOnce({ turn: { id: "turn_1" } });
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          liveSession: {
            sessionId: "d".repeat(32),
            relayUrl: "wss://www.humanthread.cn/live-session/execution",
            authorization: "lst1.payload.signature",
            initialCols: 120,
            initialRows: 36,
            runtime: {
              endpoint: "https://model.example.com/v1",
              apiKey: "worker-model-key",
              model: "gpt-5.6-sol",
              reasoningEffort: "high",
            },
          },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult: vi.fn().mockResolvedValue(undefined),
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined),
        request,
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
        endpoint: () => "ws://127.0.0.1:32123",
      }),
      onLiveSession,
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onLiveSession).toHaveBeenCalledOnce());
    expect(onLiveSession).toHaveBeenCalledWith(expect.objectContaining({
      threadId: "thread_live_1",
      assignment: expect.objectContaining({ liveSession: expect.objectContaining({ sessionId: "d".repeat(32) }) }),
    }));
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();
    await execution;
  });

  it("hands the active turn id to the live session so page callbacks can steer it", async () => {
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const setActiveTurnId = vi.fn();
    const onLiveSession = vi.fn().mockResolvedValue({
      close: vi.fn().mockResolvedValue(undefined),
      setActiveTurnId,
    });
    const request = vi.fn().mockImplementation(async (method: string) => (
      method === "thread/start"
        ? { thread: { id: "thread_live_turn" } }
        : method === "turn/start"
          ? { turn: { id: "turn_active_7" } }
          : {}
    ));
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          liveSession: {
            sessionId: "e".repeat(32),
            relayUrl: "wss://www.humanthread.cn/live-session/execution",
            authorization: "lst1.payload.signature",
            initialCols: 120,
            initialRows: 36,
            runtime: {
              endpoint: "https://model.example.com/v1",
              apiKey: "worker-model-key",
              model: "gpt-5.6-sol",
              reasoningEffort: "high",
            },
          },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult: vi.fn().mockResolvedValue(undefined),
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined),
        request,
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
        endpoint: () => "ws://127.0.0.1:32123",
      }),
      onLiveSession,
    });

    const execution = runtime.tick();
    // Codex requires expectedTurnId on `turn/steer`; without this hand-off the
    // page callback would be rejected and the interaction could never resume.
    await vi.waitFor(() => expect(setActiveTurnId).toHaveBeenCalledWith("turn_active_7"));
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();
    await execution;
  });

  it("starts a taskless direct Worker LiveSession without reporting a business result", async () => {
    const onDirectLiveSession = vi.fn().mockResolvedValue({ close: vi.fn().mockResolvedValue(undefined) });
    const request = vi.fn().mockResolvedValue({ thread: { id: "thread_direct_worker" } });
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({
          assignment: null,
          liveSession: {
            sessionId: "d".repeat(32),
            kind: "worker",
            projectId: "project_1",
            taskId: null,
            executionPolicy: "direct",
            relayUrl: `wss://www.humanthread.cn/live-session/execution?sessionId=${"d".repeat(32)}`,
            authorization: "lst1.payload.signature",
            initialCols: 120,
            initialRows: 36,
            runtime: {
              endpoint: "https://model.example.com/v1",
              apiKey: "worker-model-key",
              model: "gpt-5.6-sol",
              reasoningEffort: "high",
            },
          },
        }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult,
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn(),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined),
        request,
        subscribe: vi.fn().mockReturnValue(() => undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        endpoint: () => "ws://127.0.0.1:32123",
      }),
      ensureDirectory: vi.fn().mockResolvedValue(undefined),
      onDirectLiveSession,
    });

    await runtime.tick();
    await vi.waitFor(() => expect(onDirectLiveSession).toHaveBeenCalledOnce());

    expect(onDirectLiveSession).toHaveBeenCalledWith(expect.objectContaining({
      session: expect.objectContaining({ sessionId: "d".repeat(32), executionPolicy: "direct" }),
      threadId: "thread_direct_worker",
    }));
    expect(reportResult).not.toHaveBeenCalled();
    await runtime.drain();
    const handle = await onDirectLiveSession.mock.results[0]?.value;
    expect(handle.close).toHaveBeenCalledOnce();
  });

  it("starts a taskless DeepSeek LiveSession without touching the Codex app-server", async () => {
    const providerHarness = {
      start: vi.fn().mockResolvedValue(undefined),
      runTurn: vi.fn(),
      stop: vi.fn().mockResolvedValue(undefined),
    };
    const providerHarnessFactory = vi.fn().mockResolvedValue(providerHarness);
    const appServer = vi.fn();
    const onDirectLiveSession = vi.fn().mockResolvedValue({ close: vi.fn().mockResolvedValue(undefined) });
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({
          assignment: null,
          liveSession: {
            sessionId: "e".repeat(32),
            kind: "worker",
            projectId: "project_1",
            taskId: null,
            executionPolicy: "direct",
            relayUrl: `wss://www.humanthread.cn/live-session/execution?sessionId=${"e".repeat(32)}`,
            authorization: "lst1.payload.signature",
            initialCols: 120,
            initialRows: 36,
            runtime: {
              provider: "deepseek",
              endpoint: "https://model.example.com/v1",
              apiKey: "worker-model-key",
              model: "deepseek-chat",
              reasoningEffort: "high",
            },
          },
        }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult: vi.fn().mockResolvedValue(undefined),
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn(),
      appServer,
      providerHarness: providerHarnessFactory,
      ensureDirectory: vi.fn().mockResolvedValue(undefined),
      onDirectLiveSession,
    } as never);

    await runtime.tick();
    await vi.waitFor(() => expect(onDirectLiveSession).toHaveBeenCalledOnce());
    expect(appServer).not.toHaveBeenCalled();
    expect(providerHarnessFactory).toHaveBeenCalledWith("deepseek", expect.objectContaining({
      model: "deepseek-chat",
      apiKey: "worker-model-key",
    }));
    expect(onDirectLiveSession).toHaveBeenCalledWith(expect.objectContaining({
      provider: "deepseek",
      providerHarness,
      appServer: null,
    }));
    await runtime.drain();
  });

  it("keeps stdio for plain runs and asks for WebSocket only when a TUI attaches", async () => {
    const transports: Array<"stdio" | "websocket" | undefined> = [];
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult: vi.fn().mockResolvedValue(undefined),
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: (options) => {
        transports.push(options?.transport);
        return {
          start: vi.fn().mockResolvedValue(undefined),
          request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
          subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
          stop: vi.fn().mockResolvedValue(undefined),
        };
      },
      now: () => new Date("2026-08-24T08:00:00.000Z"),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();
    await execution;

    expect(transports).toEqual([undefined]);
  });

  it("starts Codex with only the current lease checklist MCP and synchronizes its server sequence", async () => {
    const start = vi.fn().mockResolvedValue(undefined);
    const currentSequence = vi.fn().mockResolvedValue(9);
    const request = vi.fn().mockResolvedValue({ thread: { id: "thread_1" } });
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          checklistMcp: { url: "https://platform.example.com/api/worker-pools/assignments/agent_run_1/checklist-mcp" },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined), reportResult: vi.fn().mockResolvedValue(undefined),
        heartbeat: vi.fn().mockResolvedValue(undefined), currentSequence,
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: () => ({
        start, request, subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }), stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();
    await execution;

    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      checklistMcp: {
        url: "https://platform.example.com/api/worker-pools/assignments/agent_run_1/checklist-mcp",
        headers: {
          "x-worker-pool-session": "htwps_session",
          "x-humanthread-worker-pool": "a".repeat(32),
        },
      },
    }));
    expect(request.mock.calls.find(([method]) => method === "turn/start")?.[1]).toMatchObject({
      input: [{ text: expect.stringContaining(assignment.prompt) }],
    });
    expect(currentSequence).toHaveBeenCalledOnce();
  });

  it("快照保存失败时不得上报章节成功", async () => {
    const startedCodexHomes: string[] = [];
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const runOnce = async (memoryScopeKey: string) => {
      const onNotificationBox: { current?: (event: { method: string; params: unknown }) => void } = {};
      const runtime = createWorkerRuntime({
        config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
        api: {
          register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
          claim: vi.fn().mockResolvedValue({ assignment: { ...assignment, memoryScopeKey } }),
          reportEvent: vi.fn().mockResolvedValue(undefined),
          reportResult,
          heartbeat: vi.fn().mockResolvedValue(undefined),
        },
        outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
        prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
        appServer: () => ({
          start: vi.fn().mockImplementation(async (input: { codexHome: string }) => {
            startedCodexHomes.push(input.codexHome);
          }),
          request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
          subscribe: vi.fn().mockImplementation((listener) => {
            onNotificationBox.current = listener;
            return () => undefined;
          }),
          stop: vi.fn().mockRejectedValue(Object.assign(new Error("snapshot failed"), { code: "provider_state_snapshot_failed" })),
        }),
      });
      const execution = runtime.tick();
      await vi.waitFor(() => expect(onNotificationBox.current).toBeTypeOf("function"));
      onNotificationBox.current?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
      await runtime.drain();
      await execution;
      expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ result: expect.objectContaining({ outcome: "failure", failure: expect.objectContaining({ code: "provider_state_snapshot_failed" }) }) }));
    };

    await runOnce("1".repeat(32));
  });

  it("keeps one Codex home per task scope so a retry inherits its own memory", async () => {
    const startedCodexHomes: string[] = [];
    const runOnce = async (memoryScopeKey: string) => {
      const onNotificationBox: { current?: (event: { method: string; params: unknown }) => void } = {};
      const runtime = createWorkerRuntime({
        config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
        api: {
          register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
          claim: vi.fn().mockResolvedValue({ assignment: { ...assignment, memoryScopeKey } }),
          reportEvent: vi.fn().mockResolvedValue(undefined),
          reportResult: vi.fn().mockResolvedValue(undefined),
          heartbeat: vi.fn().mockResolvedValue(undefined),
        },
        outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
        prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
        appServer: () => ({
          start: vi.fn().mockImplementation(async (input: { codexHome: string }) => {
            startedCodexHomes.push(input.codexHome);
          }),
          request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
          subscribe: vi.fn().mockImplementation((listener) => {
            onNotificationBox.current = listener;
            return () => undefined;
          }),
          stop: vi.fn().mockResolvedValue(undefined),
        }),
      });
      const execution = runtime.tick();
      await vi.waitFor(() => expect(onNotificationBox.current).toBeTypeOf("function"));
      onNotificationBox.current?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
      await runtime.drain();
      await execution;
    };

    const taskScope = "1".repeat(32);
    await runOnce(taskScope);
    await runOnce(taskScope);
    await runOnce("2".repeat(32));

    // 同一任务的重跑复用同一个 CODEX_HOME（memory 才继承），不同任务隔离。
    expect(startedCodexHomes).toEqual([
      `/state/codex/${taskScope}`,
      `/state/codex/${taskScope}`,
      `/state/codex/${"2".repeat(32)}`,
    ]);
  });

  it("enables thread memory and fails the stage when the provider refuses", async () => {
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === "thread/memoryMode/set") throw new Error("thread/memoryMode/set requires experimentalApi capability");
      return { thread: { id: "thread_1" } };
    });
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const onExecutionFailure = vi.fn();
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: { ...assignment, memoryScopeKey: "3".repeat(32) } }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult,
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined),
        request,
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
      onExecutionFailure,
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();
    await execution;

    expect(request).toHaveBeenCalledWith("thread/memoryMode/set", { threadId: "thread_1", mode: "enabled" });
    // memory 打不开就不能假装继承成功：这一轮必须失败关闭。
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        failure: expect.objectContaining({ code: "provider_memory_unavailable" }),
      }),
    }));
  });

  it("prefers the Codex runtime installed on the Worker state directory", () => {
    const stateDirectory = "/var/lib/humanthread";
    const installed = `${stateDirectory}/codex-runtime/0.160.0/node_modules/.bin/codex`;

    // 安装过的版本必须走 PVC 里的绝对路径，否则热更新等于没生效。
    expect(resolveCodexExecutable({
      stateDirectory,
      version: "0.160.0",
      exists: (path) => path === installed,
    })).toEqual({ executable: installed, source: "pvc", version: "0.160.0" });

    // 入口脚本只在核实过版本之后才导出绝对路径，因此它优先于本地探测。
    expect(resolveCodexExecutable({
      stateDirectory,
      version: "0.160.0",
      executablePath: "/state/codex-runtime/0.160.0/node_modules/.bin/codex",
      exists: () => false,
    })).toEqual({
      executable: "/state/codex-runtime/0.160.0/node_modules/.bin/codex",
      source: "pvc",
      version: "0.160.0",
    });
  });

  it("falls back to the image baseline when the pinned version is absent", () => {
    expect(resolveCodexExecutable({
      stateDirectory: "/var/lib/humanthread",
      version: "0.160.0",
      exists: () => false,
    })).toEqual({ executable: "codex", source: "image_baseline", version: "0.160.0" });
    expect(resolveCodexExecutable({
      stateDirectory: "/var/lib/humanthread",
      version: null,
      exists: () => true,
    })).toEqual({ executable: "codex", source: "image_baseline", version: null });
  });

  it("reports the resolved Codex version and profile to the platform", async () => {
    const onWorkerNotice = vi.fn();
    const stateDirectory = "/state";
    const installed = `${stateDirectory}/codex-runtime/0.160.0/node_modules/.bin/codex`;
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "worker-1",
        capabilities: {},
        requestedConcurrency: 1,
        stateDirectory,
        codexProfile: "standard-verified",
        codexVersion: "0.160.0",
        codexExecutable: installed,
      },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: null }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult: vi.fn().mockResolvedValue(undefined),
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue("/state/worktree"),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined),
        request: vi.fn(),
        subscribe: vi.fn(() => () => undefined),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
      onWorkerNotice,
    });

    await runtime.tick();
    await runtime.drain();

    expect(onWorkerNotice).toHaveBeenCalledWith(expect.objectContaining({
      event: "worker.codex.version_resolved",
      profile: "standard-verified",
      version: "0.160.0",
      source: "pvc",
    }));
  });

  it("reports a Codex version fallback instead of pretending the pinned one ran", async () => {
    const onWorkerNotice = vi.fn();
    const registered = vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" });
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "worker-1",
        capabilities: {},
        requestedConcurrency: 1,
        stateDirectory: "/nonexistent-state",
        codexProfile: "standard-verified",
        codexVersion: "0.160.0",
      },
      api: {
        register: registered,
        claim: vi.fn().mockResolvedValue({ assignment: null }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult: vi.fn().mockResolvedValue(undefined),
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue("/state/worktree"),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined),
        request: vi.fn(),
        subscribe: vi.fn(() => () => undefined),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
      onWorkerNotice,
    });

    await runtime.tick();
    await runtime.drain();

    // 平台不允许被写上一个没有核实过的版本：兜底时只报 profile，不报版本。
    expect(registered).toHaveBeenCalledWith(expect.objectContaining({ codexProfile: "standard-verified" }));
    expect(registered.mock.calls[0]?.[0]).not.toHaveProperty("codexVersion");
    expect(onWorkerNotice).toHaveBeenCalledWith(expect.objectContaining({
      event: "worker.codex.version_fallback",
      version: null,
      source: "image_baseline",
    }));
  });

  it("tells the model to continue from the answer a human already submitted", async () => {
    const start = vi.fn().mockResolvedValue(undefined);
    const request = vi.fn().mockResolvedValue({ thread: { id: "thread_1" } });
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          resumedPageAnswer: {
            interactionId: "interaction_1",
            submissionId: "submission_1",
            answers: { decision: ["approve"] },
            body: "approved",
            submittedAt: "2026-08-24T07:59:00.000Z",
          },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult: vi.fn().mockResolvedValue(undefined),
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: () => ({
        start,
        request,
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();
    await execution;

    const prompt = (request.mock.calls.find(([method]) => method === "turn/start")?.[1] as { input: Array<{ text: string }> })
      .input[0]?.text ?? "";
    // 答案必须落在 stage prompt 里，模型不调用 MCP 工具也能看到；并且明确要求
    // 直接继续、不得为同一个决定再问一次。
    expect(prompt).toContain("interaction_1");
    expect(prompt).toContain("submission_1");
    expect(prompt).toContain("approved");
    expect(prompt).toContain("不得重复询问");
  });

  it("tells the model to continue from the human's intervention decision", async () => {
    const request = vi.fn().mockResolvedValue({ thread: { id: "thread_1" } });
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          interventionDecision: {
            interactionId: "workflow-interaction:03e6",
            action: "resume_checkpoint",
            reason: "分支已按 main 重建，请继续。",
            actorUserId: "user_1",
            decidedAt: "2026-10-17T08:00:00.000Z",
          },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult: vi.fn().mockResolvedValue(undefined),
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined),
        request,
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();
    await execution;

    const prompt = (request.mock.calls.find(([method]) => method === "turn/start")?.[1] as { input: Array<{ text: string }> })
      .input[0]?.text ?? "";
    // 人的决定必须出现在 stage prompt 里，否则模型会就同一个问题再问一次。
    expect(prompt).toContain("workflow-interaction:03e6");
    expect(prompt).toContain("分支已按 main 重建，请继续。");
    expect(prompt).toContain("不得重复询问");
  });

  it("sends the checklist execution contract when a checklist MCP is available", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const start = vi.fn().mockResolvedValue(undefined);
    const request = vi.fn().mockResolvedValue({ thread: { id: "thread_1" } });
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          checklistMcp: { url: "https://platform.example.com/checklist" },
          executionSnapshot: { ...assignment.executionSnapshot, deliveryPolicy: { requireGitDelivery: false } },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue("/state/worktree"),
      appServer: () => ({
        start, request,
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
      now: () => new Date("2026-08-24T08:00:00.000Z"),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();
    await execution;

    expect(request.mock.calls.find(([method]) => method === "turn/start")?.[1]).toMatchObject({
      input: [{ text: expect.stringContaining("create_runtime_checklist") }],
    });
    expect(reportResult).toHaveBeenCalled();
  });

  it("reports a failed stage when the agent declares the stage blocked", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          executionSnapshot: { ...assignment.executionSnapshot, deliveryPolicy: { requireGitDelivery: false } },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue("/state/worktree"),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined), request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    // The chapter stages must not report success when the agent says it could
    // not do the work: this run advanced eight nodes while producing nothing.
    onNotification?.({
      method: "turn/completed",
      params: {
        turn: {
          status: "completed",
          result: {
            status: "NEEDS_CLARIFICATION",
            issueType: "UPSTREAM_CONFIRMATION_AND_AUDIT_INPUTS_MISSING",
            summary: "POLISH_CHAPTER cannot start: the CH-019 to CH-021 plan remains awaiting_confirmation.",
            confidence: 1,
            evidence: [],
            artifacts: [],
            checkpoint: null,
          },
        },
      },
    });
    await runtime.drain();
    await execution;

    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "failure",
        failure: expect.objectContaining({
          status: "NEEDS_CLARIFICATION",
          code: "UPSTREAM_CONFIRMATION_AND_AUDIT_INPUTS_MISSING",
        }),
      }),
    }));
  });

  it("forwards the return node a blocked stage names so the platform can route it automatically", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          executionSnapshot: { ...assignment.executionSnapshot, deliveryPolicy: { requireGitDelivery: false } },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue("/state/worktree"),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined), request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    // The stage diagnosed that the audit demands a rewrite. Returning there is
    // an automation decision, so the node must travel with the failure instead
    // of degrading into a human intervention.
    onNotification?.({
      method: "turn/completed",
      params: {
        turn: {
          status: "completed",
          result: {
            status: "NEEDS_CLARIFICATION",
            issueType: "AUDIT_REQUIRES_REWRITE",
            summary: "The authoritative audit returns REVISE and requires WRITE_CHAPTER.",
            confidence: 1,
            suggestedRoute: "WRITE_CHAPTER",
            evidence: [],
            artifacts: [],
            checkpoint: null,
          },
        },
      },
    });
    await runtime.drain();
    await execution;

    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "failure",
        failure: expect.objectContaining({
          status: "NEEDS_CLARIFICATION",
          code: "AUDIT_REQUIRES_REWRITE",
          suggestedRoute: "WRITE_CHAPTER",
        }),
      }),
    }));
  });

  it("preserves a return node declared inside a terminal failure summary", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          executionSnapshot: { ...assignment.executionSnapshot, deliveryPolicy: { requireGitDelivery: false } },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue("/state/worktree"),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined), request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({
      method: "turn/completed",
      params: {
        turn: {
          status: "completed",
          result: {
            status: "FAILED",
            issueType: "UPSTREAM_EVIDENCE_MISSING",
            summary: "The current audit is stale. suggestedRoute: AUDIT_CHAPTER.",
            confidence: 1,
            evidence: [],
            artifacts: [],
            checkpoint: null,
          },
        },
      },
    });
    await runtime.drain();
    await execution;

    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "failure",
        failure: expect.objectContaining({
          code: "UPSTREAM_EVIDENCE_MISSING",
          suggestedRoute: "AUDIT_CHAPTER",
        }),
      }),
    }));
  });

  it("reports a failed stage when the agent declares it inside a fenced stage result", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          executionSnapshot: { ...assignment.executionSnapshot, deliveryPolicy: { requireGitDelivery: false } },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue("/state/worktree"),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined), request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    // Stage agents report through a fenced stage-result block inside their
    // final message. The Worker previously forwarded only the prose and
    // reported success, so a blocked stage still advanced the Loop.
    onNotification?.({
      method: "turn/completed",
      params: {
        turn: {
          status: "completed",
          result: [
            "`POLISH_CHAPTER` cannot proceed.",
            "",
            "```json",
            JSON.stringify({
              status: "NEEDS_CLARIFICATION",
              issueType: "UPSTREAM_CONFIRMATION_AND_AUDIT_INPUTS_MISSING",
              summary: "CH-019 to CH-021 have no drafts, independent reviews, or chapter audits.",
              confidence: 1,
              evidence: [],
              artifacts: [],
              checkpoint: null,
            }),
            "```",
          ].join("\n"),
        },
      },
    });
    await runtime.drain();
    await execution;

    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "failure",
        failure: expect.objectContaining({
          status: "NEEDS_CLARIFICATION",
          code: "UPSTREAM_CONFIRMATION_AND_AUDIT_INPUTS_MISSING",
        }),
      }),
    }));
  });

  it("reports a failed delivery when Codex ends without a pushed task commit", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment }),
        reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue({
        cwd: "/state/worktrees/agent_run_1",
        inspectDelivery: vi.fn().mockResolvedValue({
          branch: "task/2026-HUMANTHR1",
          baseCommit: "b".repeat(40),
          headCommit: "b".repeat(40),
          remoteHeadCommit: "b".repeat(40),
          commits: [],
          changedFiles: [],
          clean: true,
        }),
      }),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined), request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }), stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();
    await execution;
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "failure",
        output: { errorCode: "delivery_no_changes", message: "Codex completed without a committed task change on the task branch" },
        failure: expect.objectContaining({ code: "delivery_no_changes" }),
      }),
    }));
  });

  it("preserves a redacted provider diagnostic when Codex reports a failed turn", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment }),
        reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue({ cwd: "/state/worktrees/agent_run_1", inspectDelivery: vi.fn() }),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined), request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }), stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({
      method: "turn/completed",
      params: {
        turn: {
          status: "failed",
          error: {
            code: "invalid_request_error",
            httpStatus: 400,
            message: "upstream rejected configured-key",
            requestId: "req_123",
          },
        },
      },
    });
    await runtime.drain();
    await execution;

    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        output: expect.objectContaining({
          errorCode: "provider_error",
          providerDiagnostic: {
            code: "invalid_request_error",
            httpStatus: 400,
            message: "upstream rejected [redacted]",
            requestId: "req_123",
          },
        }),
      }),
    }));
  });

  /**
   * The transient-retry contract: a 429/503 is the provider asking for a
   * moment, not a stage failure. The Attempt must keep running (no
   * `worker.stage.failed`, no `onExecutionFailure`) and the next turn must be
   * issued on the same thread with a continuation instruction.
   */
  const transientTurnRig = (
    failurePayloads: Array<Record<string, unknown>>,
    options: { retryMax?: number } = {},
  ) => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const reportEvent = vi.fn().mockResolvedValue(undefined);
    const onExecutionFailure = vi.fn();
    const inspectDelivery = vi.fn().mockResolvedValue({
      branch: "task/2026-HUMANTHR1",
      baseCommit: "b".repeat(40),
      headCommit: "c".repeat(40),
      remoteHeadCommit: "c".repeat(40),
      commits: [{ sha: "c".repeat(40), subject: "Continue the task" }],
      changedFiles: ["apps/web/src/app/page.tsx"],
      clean: true,
    });
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const request = vi.fn().mockImplementation(async (method: string) => (
      method === "thread/start" ? { thread: { id: "thread_transient" } } : { turn: { id: `turn_${request.mock.calls.length}` } }
    ));
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "worker-1",
        capabilities: {},
        requestedConcurrency: 1,
        stateDirectory: "/state",
        transientTurnRetryMax: options.retryMax ?? 5,
        transientTurnRetryDelayMs: 0,
      },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment }),
        reportEvent,
        reportResult,
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue({ cwd: "/state/worktrees/agent_run_1", inspectDelivery }),
      onExecutionFailure,
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined),
        request,
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });
    const notifications = () => onNotification;
    const turnStarts = () => request.mock.calls.filter(([method]) => method === "turn/start");
    return { runtime, reportResult, reportEvent, onExecutionFailure, notifications, turnStarts, failurePayloads };
  };

  it("preserves the transient failure retry budget after checklist progress", async () => {
    const rig=transientTurnRig([],{retryMax:1});
    const execution=rig.runtime.tick();
    await vi.waitFor(()=>expect(rig.notifications()).toBeTypeOf('function'));
    for(let i=1;i<=3;i++){
      const result='```json\n'+JSON.stringify({humanThreadChecklistUpdates:[{itemId:'step'+i,status:'succeeded',evidenceRefs:[]}]})+'\n```';
      rig.notifications()?.({method:'turn/completed',params:{turn:{status:'completed',result}}});
      await vi.waitFor(()=>expect(rig.turnStarts()).toHaveLength(i+1));
    }
    rig.notifications()?.({method:'turn/completed',params:{turn:{status:'failed',error:{code:'rate_limit_exceeded',httpStatus:429,message:'Too many requests'}}}});
    await vi.waitFor(()=>expect(rig.turnStarts()).toHaveLength(5));
    rig.notifications()?.({method:'turn/completed',params:{turn:{status:'completed',result:{status:'SUCCESS'}}}});
    await rig.runtime.drain();await execution;
    expect(rig.reportResult).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({result:expect.objectContaining({outcome:'success'})}));
    expect(rig.turnStarts().map(([,params])=>(params as {threadId:string}).threadId)).toEqual(Array(5).fill('thread_transient'));
  });

  it("re-issues the turn on the same thread when the provider fails it with HTTP 429", async () => {
    const rig = transientTurnRig([
      { code: "rate_limit_exceeded", type: "rate_limit_error", httpStatus: 429, message: "Too many requests" },
    ]);
    const execution = rig.runtime.tick();
    await vi.waitFor(() => expect(rig.notifications()).toBeTypeOf("function"));
    rig.notifications()?.({
      method: "turn/completed",
      params: { turn: { status: "failed", error: rig.failurePayloads[0] } },
    });
    // The retry starts on its own; the second turn must be the one that completes.
    await vi.waitFor(() => expect(rig.turnStarts().length).toBe(2));
    rig.notifications()?.({ method: "turn/completed", params: { turn: { status: "completed", result: { status: "SUCCESS" } } } });
    await rig.runtime.drain();
    await execution;

    const [first, second] = rig.turnStarts();
    // Same thread and same Codex home: the retry continues the interrupted
    // work instead of starting the stage over.
    expect((first?.[1] as { threadId: string }).threadId).toBe("thread_transient");
    expect((second?.[1] as { threadId: string }).threadId).toBe("thread_transient");
    const firstText = (first?.[1] as { input: Array<{ text: string }> }).input[0]?.text ?? "";
    const secondText = (second?.[1] as { input: Array<{ text: string }> }).input[0]?.text ?? "";
    expect(firstText).toContain("Implement the assigned change");
    expect(firstText).toContain("交流语言：中文（zh-CN）");
    expect(firstText).toContain("request_workflow_intervention");
    expect(secondText).toContain("交流语言：中文（zh-CN）");
    expect(secondText).toContain("继续");
    expect(secondText).not.toContain("Implement the assigned change");
    expect(lifecycleEventTypes(rig.reportEvent)).toContain("worker.turn.retrying");
    expect(lifecycleEventTypes(rig.reportEvent)).not.toContain("worker.stage.failed");
    expect(rig.onExecutionFailure).not.toHaveBeenCalled();
    expect(rig.reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({ outcome: "success" }),
    }));
  });

  it("re-issues the turn when the provider reports HTTP 503 without an HTTP status field", async () => {
    const rig = transientTurnRig([
      { code: "service_unavailable", message: "upstream overloaded" },
    ]);
    const execution = rig.runtime.tick();
    await vi.waitFor(() => expect(rig.notifications()).toBeTypeOf("function"));
    rig.notifications()?.({ method: "turn/failed", params: { error: rig.failurePayloads[0] } });
    await vi.waitFor(() => expect(rig.turnStarts().length).toBe(2));
    rig.notifications()?.({ method: "turn/completed", params: { turn: { status: "completed", result: { status: "SUCCESS" } } } });
    await rig.runtime.drain();
    await execution;

    expect(lifecycleEventTypes(rig.reportEvent)).not.toContain("worker.stage.failed");
    expect(rig.reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({ outcome: "success" }),
    }));
  });

  it("fails the stage only after the transient retry budget is exhausted", async () => {
    const rig = transientTurnRig([
      { code: "rate_limit_exceeded", httpStatus: 429, message: "Too many requests" },
      { code: "rate_limit_exceeded", httpStatus: 429, message: "Too many requests" },
      { code: "rate_limit_exceeded", httpStatus: 429, message: "Too many requests" },
    ], { retryMax: 2 });
    const execution = rig.runtime.tick();
    for (let turn = 0; turn < rig.failurePayloads.length; turn += 1) {
      await vi.waitFor(() => expect(rig.turnStarts().length).toBe(turn + 1));
      rig.notifications()?.({
        method: "turn/completed",
        params: { turn: { status: "failed", error: rig.failurePayloads[turn] } },
      });
    }
    await rig.runtime.drain();
    await execution;

    // Three turns total: the initial one plus two retries from the configured
    // budget; the exhausted third failure is what finally fails the stage.
    expect(rig.turnStarts()).toHaveLength(3);
    expect(lifecycleEventTypes(rig.reportEvent).filter((event) => event === "worker.turn.retrying")).toHaveLength(2);
    expect(lifecycleEventTypes(rig.reportEvent)).toContain("worker.stage.failed");
    // What the platform receives must name the transient cause, otherwise its
    // failure decision opens an intervention labelled "unrecognized failure".
    expect(rig.onExecutionFailure).toHaveBeenCalledWith(expect.objectContaining({ code: "rate_limited" }));
    expect(rig.reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "failure",
        failure: expect.objectContaining({
          code: "rate_limited",
          categoryHint: "transient_technical",
          retryHint: expect.objectContaining({ recommended: true }),
        }),
      }),
    }));
  });

  it("does not auto-continue a turn the provider failed for a non-transient reason", async () => {
    const rig = transientTurnRig([
      { code: "invalid_request_error", httpStatus: 400, message: "Prompt is too long for this model" },
    ]);
    const execution = rig.runtime.tick();
    await vi.waitFor(() => expect(rig.notifications()).toBeTypeOf("function"));
    rig.notifications()?.({ method: "turn/completed", params: { turn: { status: "failed", error: rig.failurePayloads[0] } } });
    await rig.runtime.drain();
    await execution;

    expect(rig.turnStarts()).toHaveLength(1);
    expect(lifecycleEventTypes(rig.reportEvent)).not.toContain("worker.turn.retrying");
    expect(lifecycleEventTypes(rig.reportEvent)).toContain("worker.stage.failed");
    expect(rig.reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({ outcome: "failure" }),
    }));
  });

  it("keeps a running provider alive through a temporary heartbeat transport error", async () => {
    let transportFailure = false;
    let subscribed = false;
    let notify: ((event: { method: string; params: unknown }) => void) | undefined;
    const renewLock = vi.fn().mockResolvedValue(undefined);
    const cleanup = vi.fn().mockResolvedValue(undefined);
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state", heartbeatIntervalMs: 5 },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment }),
        heartbeat: vi.fn(async () => { if (transportFailure) throw Object.assign(new Error("network unavailable"), { code: "ECONNRESET" }); }),
        reportEvent: vi.fn(), reportResult: vi.fn(),
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree: vi.fn().mockResolvedValue({ ...deliveredWorktree, cleanup, renewLock }),
      appServer: () => ({ start: vi.fn(), request: vi.fn().mockResolvedValue({ thread: { id: "thread_current" } }),
        subscribe: vi.fn((listener) => { subscribed = true; notify = listener; return () => undefined; }), stop: vi.fn().mockResolvedValue(undefined) }),
    });
    await runtime.tick();
    await vi.waitFor(() => expect(subscribed).toBe(true));
    transportFailure = true;
    await vi.waitFor(() => expect(runtime.state()).toBe("degraded"));
    expect(cleanup).not.toHaveBeenCalled();
    const before = renewLock.mock.calls.length;
    await vi.waitFor(() => expect(renewLock.mock.calls.length).toBeGreaterThan(before));
    transportFailure = false;
    notify?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it("stops the provider and releases its workspace after authoritative lease revocation", async () => {
    let revoked = false;
    let subscribed = false;
    const stop = vi.fn().mockResolvedValue(undefined);
    const renewLock = vi.fn().mockResolvedValue(undefined);
    const cleanup = vi.fn().mockResolvedValue(undefined);
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state", heartbeatIntervalMs: 5 },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment }),
        heartbeat: vi.fn(async () => { if (revoked) throw Object.assign(new Error("执行已被替代"), { code: "stale_lease" }); }),
        reportEvent: vi.fn().mockResolvedValue(undefined), reportResult,
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree: vi.fn().mockResolvedValue({ ...deliveredWorktree, cleanup, renewLock }),
      appServer: () => ({ start: vi.fn(), request: vi.fn().mockResolvedValue({ thread: { id: "thread_old" } }),
        subscribe: vi.fn(() => { subscribed = true; return () => undefined; }), stop }),
    });
    await runtime.tick();
    await vi.waitFor(() => expect(subscribed).toBe(true));
    await vi.waitFor(() => expect(renewLock).toHaveBeenCalled());
    revoked = true;
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalled(), { timeout: 250 });
    await runtime.drain();
    expect(stop).toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({ outcome: "failure", failure: expect.objectContaining({ code: "stale_lease" }) }),
    }));
  });

  it.each(["factory", "start", "delivery", "collect"] as const)("撤销发生在 %s 等待期间时禁止迟到启动或继续交付", async (phase) => {
    let revoked = false;
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const stop = vi.fn().mockResolvedValue(undefined);
    const start = vi.fn(async () => { if (phase === "start") { entered = true; await gate; } });
    const runTurn = vi.fn(async function* () { yield { type: "run.completed" as const, result: { done: true } }; });
    const harness = { start, stop, runTurn };
    const inspectDelivery = vi.fn(async () => {
      if (phase === "delivery") { entered = true; await gate; }
      return deliveredWorktree.inspectDelivery();
    });
    const collectReviewArtifacts = vi.fn(async () => {
      if (phase === "collect") { entered = true; await gate; }
      return [{ relativePath: "generated/reviews/current.html", content: "review" }];
    });
    const uploadArtifact = vi.fn().mockResolvedValue({ storageKey: "review" });
    const cleanup = vi.fn().mockResolvedValue(undefined);
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state", heartbeatIntervalMs: 5 },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "session" }),
        claim: vi.fn().mockResolvedValue({ assignment: cloneAssignment("deepseek") }),
        heartbeat: vi.fn(async () => { if (revoked) throw Object.assign(new Error("执行已撤销"), { code: "stale_lease" }); }),
        reportEvent: vi.fn(), reportResult, uploadArtifact,
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree: vi.fn().mockResolvedValue({ ...deliveredWorktree, inspectDelivery, cleanup }),
      appServer: vi.fn(), collectReviewArtifacts,
      providerHarness: vi.fn(async () => { if (phase === "factory") { entered = true; await gate; } return harness; }),
    });
    await runtime.tick();
    await vi.waitFor(() => expect(entered).toBe(true));
    revoked = true;
    await vi.waitFor(() => expect(runtime.state()).toBe("degraded"));
    if (phase === "delivery" || phase === "collect") expect(cleanup).not.toHaveBeenCalled();
    release();
    await runtime.drain();
    await vi.waitFor(() => expect(stop).toHaveBeenCalled());
    if (phase === "factory") expect(start).not.toHaveBeenCalled();
    if (phase === "factory" || phase === "start") expect(runTurn).not.toHaveBeenCalled();
    expect(uploadArtifact).not.toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({ outcome: "failure", failure: expect.objectContaining({ code: "stale_lease" }) }),
    }));
  });

  it("keeps the assignment lease alive while the worktree is still being prepared", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const heartbeat = vi.fn().mockResolvedValue(undefined);
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    let releasePrepare: () => void = () => undefined;
    const prepareGate = new Promise<void>((resolve) => { releasePrepare = resolve; });
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "worker-1",
        capabilities: {},
        requestedConcurrency: 1,
        stateDirectory: "/state",
        heartbeatIntervalMs: 5,
      },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          executionSnapshot: { ...assignment.executionSnapshot, deliveryPolicy: { requireGitDelivery: false } },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult,
        heartbeat,
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      // A slow clone must not let the 60s lease expire before app-server start,
      // which is where the old code began heartbeating.
      prepareWorktree: vi.fn().mockImplementation(async () => {
        await prepareGate;
        return "/state/worktree";
      }),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined), request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
      now: () => new Date("2026-08-24T08:00:00.000Z"),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(heartbeat.mock.calls.length).toBeGreaterThanOrEqual(2));
    releasePrepare();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();
    await execution;

    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({ outcome: "success" }),
    }));
  });

  it.each(["text", "structured"])("uploads only declared review pages from %s output", async (format) => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const uploadArtifact = vi.fn().mockImplementation(async (_session, input) => ({ storageKey: `key:${input.relativePath}` }));
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          executionSnapshot: { ...assignment.executionSnapshot, deliveryPolicy: { requireGitDelivery: false } },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined),
        uploadArtifact,
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue("/state/worktree"),
      // A shared task branch accumulates every earlier batch's review page.
      collectReviewArtifacts: vi.fn().mockResolvedValue([
        { relativePath: "generated/reviews/JT100030-chapter-plan.html", content: "<html>old</html>" },
        { relativePath: "generated/reviews/JT100031-chapter-plan.html", content: "<html>current</html>" },
        { relativePath: "generated/reviews/index.html", content: "<html>index</html>" },
      ]),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined), request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({
      method: "turn/completed",
      params: {
        turn: {
          status: "completed",
          result: format === "structured" ? { status: "SUCCESS", artifacts: ["generated/reviews/JT100031-chapter-plan.html"] } : [
            "Plan refreshed.",
            "",
            "```json",
            JSON.stringify({
              execId: "main",
              status: "SUCCESS",
              issueType: "PLAN_CHAPTER_COMPLETE",
              summary: "Plan refreshed for JT100031.",
              confidence: 0.98,
              evidence: ["working/current/volume-001-batch-019-021/chapter-plan.yaml"],
              artifacts: ["generated/reviews/JT100031-chapter-plan.html"],
              checkpoint: null,
            }),
            "```",
          ].join("\n"),
        },
      },
    });
    await runtime.drain();
    await execution;

    const uploaded = uploadArtifact.mock.calls.map(([, input]) => input.relativePath);
    expect(uploaded).toEqual(["generated/reviews/JT100031-chapter-plan.html"]);
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "success",
        artifactRefs: ["key:generated/reviews/JT100031-chapter-plan.html"],
      }),
    }));
  });

  it("degrades a review-artifact upload failure instead of failing the completed turn", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const reportEvent = vi.fn().mockResolvedValue(undefined);
    const onExecutionFailure = vi.fn();
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          executionSnapshot: { ...assignment.executionSnapshot, deliveryPolicy: { requireGitDelivery: false } },
        } }),
        reportEvent,
        reportResult,
        heartbeat: vi.fn().mockResolvedValue(undefined),
        uploadArtifact: vi.fn().mockRejectedValue(Object.assign(new Error("EACCES"), { code: "review_artifact_upload_failed" })),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue("/state/worktree"),
      collectReviewArtifacts: vi.fn().mockResolvedValue([
        { relativePath: "generated/reviews/chapter-plan.html", content: "<html>review</html>" },
      ]),
      onExecutionFailure,
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined), request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: { summary: "done" } } } });
    await runtime.drain();
    await execution;

    // The Codex turn genuinely succeeded; only the optional review page upload
    // failed. That must stay a successful assignment with a degradation notice.
    expect(onExecutionFailure).not.toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({ outcome: "success" }),
    }));
    expect(reportEvent.mock.calls.map(([, event]) => event.eventType)).toContain("worker.review_artifact.degraded");
  });

  it("does not inspect or push Git delivery for a stage that does not require it", async () => {
    const inspectDelivery = vi.fn();
    const reportResult = vi.fn().mockResolvedValue(undefined);
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          executionSnapshot: {
            ...assignment.executionSnapshot,
            deliveryPolicy: { requireGitDelivery: false },
          },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue({ cwd: "/state/worktrees/prepare", inspectDelivery }),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined), request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }), stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const execution = runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();
    await execution;

    expect(inspectDelivery).not.toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "success",
        output: expect.objectContaining({ delivery: { required: false, evidence: null } }),
      }),
    }));
  });

  it("persists later lifecycle records and the result after a notification transport failure", async () => {
    // Fail the first `worker.stage.completed` delivery: that is the boundary
    // this test pins. Filtering by event type keeps it independent of how many
    // execution-phase events precede it.
    let failedOnce = false;
    const reportEvent = vi.fn(async (_session, event: { eventType: string }) => {
      if (event.eventType === "worker.stage.completed" && !failedOnce) {
        failedOnce = true;
        throw Object.assign(new Error("platform unavailable"), { code: "provider_transport_error" });
      }
    });
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const outbox = {
      enqueue: vi.fn().mockResolvedValue(undefined),
      read: vi.fn().mockResolvedValue([]),
      acknowledge: vi.fn().mockResolvedValue(undefined),
    };
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment }),
        reportEvent,
        reportResult,
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox,
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined),
        request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
      now: () => new Date("2026-08-24T08:00:00.000Z"),
    });

    await runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "item/agentMessage/delta", params: { delta: "progress" } });
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();

    expect(lifecycleEventTypes(reportEvent)).toEqual([
      "worker.assignment.claimed",
      "worker.stage.started",
      "worker.app_server.started",
      "worker.stage.completed",
    ]);
    expect(reportResult).not.toHaveBeenCalled();
    const queued = outbox.enqueue.mock.calls.map(([{ type, payload }]) => ({
      type,
      eventType: (payload as { event?: { eventType?: string } }).event?.eventType,
      sequence: (payload as { event?: { sequence?: number } }).event?.sequence,
    }));
    expect(queued
      .filter(({ eventType }) => eventType !== "loop.node.execution_phase_changed")
      .map(({ type, eventType }) => ({ type, eventType }))).toEqual([
      { type: "event", eventType: "worker.stage.completed" },
      { type: "event", eventType: "worker.cleanup.started" },
      { type: "event", eventType: "worker.cleanup.completed" },
      { type: "result", eventType: undefined },
    ]);
    // Sequences must stay strictly monotonic across the whole stream, phase
    // events included, because the platform fences appends on them.
    const sequences = queued.flatMap(({ sequence }) => sequence === undefined ? [] : [sequence]);
    expect(sequences).toEqual([...sequences].sort((left, right) => left - right));
    expect(new Set(sequences).size).toBe(sequences.length);
  });

  it("keeps a completed turn pending and replays its terminal result after a transient platform rejection", async () => {
    const reportResult = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("platform rejected checklist closure"), { code: "validation_failed" }))
      .mockResolvedValueOnce(undefined);
    const heartbeat = vi.fn().mockResolvedValue(undefined);
    const stored: Array<{ id: string; type: string; payload: unknown; createdAt: string }> = [];
    const outbox = {
      enqueue: vi.fn().mockImplementation(async ({ type, payload }) => {
        stored.push({ id: `outbox-${stored.length + 1}`, type, payload, createdAt: "2026-08-24T08:00:00.000Z" });
      }),
      read: vi.fn().mockImplementation(async () => [...stored]),
      acknowledge: vi.fn().mockImplementation(async (ids: readonly string[]) => {
        for (const id of ids) {
          const index = stored.findIndex((record) => record.id === id);
          if (index >= 0) stored.splice(index, 1);
        }
      }),
    };
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValueOnce({ assignment }).mockResolvedValue({ assignment: null }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult,
        heartbeat,
      },
      outbox,
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined),
        request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    await runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await vi.waitFor(() => expect(stored.map((record) => record.type)).toEqual(["result"]));

    expect(stored.map((record) => record.type)).toEqual(["result"]);
    expect(runtime.state()).not.toBe("degraded");

    await runtime.tick();

    expect(heartbeat).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ agentRunId: "agent_run_1" }),
      { processEpoch: expect.stringMatching(/^[a-f0-9]{32}$/u) },
    );
    expect(reportResult).toHaveBeenCalledTimes(2);
    expect(stored).toEqual([]);
  });

  it("degrades instead of falsely accepting a terminal result when its durable outbox is unavailable", async () => {
    const onExecutionFailure = vi.fn();
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult: vi.fn().mockRejectedValue(Object.assign(new Error("platform unavailable"), { code: "provider_transport_error" })),
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: {
        enqueue: vi.fn().mockImplementation(async ({ type }) => {
          if (type === "result") throw Object.assign(new Error("state volume is read-only"), { code: "worker_state_unavailable" });
        }),
        read: vi.fn().mockResolvedValue([]),
        acknowledge: vi.fn().mockResolvedValue(undefined),
      },
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined),
        request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
      onExecutionFailure,
    });

    await runtime.tick();
    await vi.waitFor(() => expect(onNotification).toBeTypeOf("function"));
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });

    await vi.waitFor(() => expect(runtime.state()).toBe("degraded"));
    expect(onExecutionFailure).toHaveBeenCalledWith(expect.objectContaining({
      agentRunId: "agent_run_1",
      code: "worker_outbox_unavailable",
    }));
    await runtime.drain();
  });

  it("rejects an incomplete execution snapshot instead of falling back to machine configuration", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const reportEvent = vi.fn().mockResolvedValue(undefined);
    const onExecutionFailure = vi.fn();
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          executionSnapshot: { ...assignment.executionSnapshot, model: { ...assignment.executionSnapshot.model, model: "" } },
        } }),
        reportEvent,
        reportResult,
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn(),
      appServer: vi.fn(),
      onExecutionFailure,
      now: () => new Date("2026-08-24T08:00:00.000Z"),
    });

    await runtime.tick();
    await runtime.drain();

    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "failure",
        failure: expect.objectContaining({ code: "configuration_required" }),
      }),
    }));
    expect(lifecycleEventTypes(reportEvent)).toEqual([
      "worker.assignment.claimed",
      "worker.stage.failed",
      "worker.cleanup.started",
      "worker.cleanup.completed",
    ]);
    expect(reportEvent.mock.invocationCallOrder.at(-1)).toBeLessThan(reportResult.mock.invocationCallOrder[0]!);
    expect(onExecutionFailure).toHaveBeenCalledWith({
      agentRunId: "agent_run_1",
      code: "configuration_required",
      summary: "Linux Worker assignment has no complete immutable Codex configuration",
    });
  });

  it("rejects an assignment addressed to another Worker instance before checkout", async () => {
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const prepareWorktree = vi.fn();
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-01", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          executionSnapshot: { ...assignment.executionSnapshot, workerInstanceId: "worker-02" },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult,
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree,
      appServer: vi.fn(),
      now: () => new Date("2026-08-24T08:00:00.000Z"),
    });

    await runtime.tick();
    await runtime.drain();

    expect(prepareWorktree).not.toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        outcome: "failure",
        failure: expect.objectContaining({ code: "worker_affinity_mismatch" }),
      }),
    }));
  });

  it("rejects a malformed provider endpoint before preparing a worktree", async () => {
    const prepareWorktree = vi.fn();
    const reportResult = vi.fn().mockResolvedValue(undefined);
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({ assignment: {
          ...assignment,
          executionSnapshot: {
            ...assignment.executionSnapshot,
            model: { ...assignment.executionSnapshot.model, endpoint: "https://codex.example.com/v1?tenant=other" },
          },
        } }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult,
        heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree,
      appServer: vi.fn(),
      now: () => new Date("2026-08-24T08:00:00.000Z"),
    });

    await runtime.tick();
    await runtime.drain();

    expect(prepareWorktree).not.toHaveBeenCalled();
    expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      result: expect.objectContaining({
        failure: expect.objectContaining({ code: "configuration_required" }),
      }),
    }));
  });

  it("never starts a second GPU assignment above the Worker resource limit", async () => {
    const second = { ...assignment, agentRunId: "agent_run_2", loopNodeAttemptId: "loop_attempt_2" };
    const reportResult = vi.fn().mockResolvedValue(undefined);
    let firstNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "worker-1", capabilities: { gpu: true }, requestedConcurrency: 2,
        resourceLimits: { gpuConcurrency: 1, unityBuildConcurrency: 1 }, stateDirectory: "/state",
      },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValueOnce({ assignment }).mockResolvedValueOnce({ assignment: second }),
        reportEvent: vi.fn().mockResolvedValue(undefined), reportResult, heartbeat: vi.fn().mockResolvedValue(undefined),
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined), request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { firstNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
      now: () => new Date("2026-08-24T08:00:00.000Z"),
    });

    await runtime.tick();
    await vi.waitFor(() => expect(firstNotification).toBeTypeOf("function"));
    await runtime.tick();

    await vi.waitFor(() => expect(reportResult).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      agentRunId: "agent_run_2",
      result: expect.objectContaining({ failure: expect.objectContaining({ code: "resource_concurrency_unavailable" }) }),
    })));
    firstNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();
  });

  it("re-registers after an expired Worker session instead of remaining degraded", async () => {
    const register = vi.fn()
      .mockResolvedValueOnce({ poolId: "a".repeat(32), sessionToken: "htwps_expired" })
      .mockResolvedValueOnce({ poolId: "a".repeat(32), sessionToken: "htwps_refreshed" });
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register,
        claim: vi.fn().mockRejectedValueOnce(Object.assign(new Error("Worker pool session is invalid"), { code: "worker_pool_unauthorized" })).mockResolvedValueOnce({ assignment: null }),
        reportEvent: vi.fn(), reportResult: vi.fn(), heartbeat: vi.fn(),
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree: vi.fn(), appServer: vi.fn(),
    });

    await runtime.tick();
    await runtime.tick();

    expect(register).toHaveBeenCalledTimes(2);
    expect(runtime.state()).toBe("idle");
  });

  it("refreshes an expired session while a turn is running so the result retains its lease", async () => {
    const initialSession = { poolId: "a".repeat(32), sessionToken: "htwps_initial" };
    const refreshedSession = { poolId: "a".repeat(32), sessionToken: "htwps_refreshed" };
    const register = vi.fn().mockResolvedValueOnce(initialSession).mockResolvedValueOnce(refreshedSession);
    const heartbeat = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(Object.assign(new Error("Worker pool session is invalid"), { code: "worker_pool_unauthorized" }))
      .mockResolvedValue(undefined);
    const reportResult = vi.fn().mockResolvedValue(undefined);
    let onNotification: ((event: { method: string; params: unknown }) => void) | undefined;
    const runtime = createWorkerRuntime({
      config: {
        instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state",
        heartbeatIntervalMs: 1,
      },
      api: {
        register,
        claim: vi.fn().mockResolvedValue({ assignment }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult,
        heartbeat,
      },
      outbox: { enqueue: vi.fn().mockResolvedValue(undefined), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn().mockResolvedValue(deliveredWorktree),
      appServer: () => ({
        start: vi.fn().mockResolvedValue(undefined),
        request: vi.fn().mockResolvedValue({ thread: { id: "thread_1" } }),
        subscribe: vi.fn().mockImplementation((listener) => { onNotification = listener; return () => undefined; }),
        stop: vi.fn().mockResolvedValue(undefined),
      }),
    });

    await runtime.tick();
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2));
    onNotification?.({ method: "turn/completed", params: { turn: { status: "completed", result: {} } } });
    await runtime.drain();

    expect(reportResult).toHaveBeenCalledWith(refreshedSession, expect.objectContaining({
      result: expect.objectContaining({ outcome: "success" }),
    }));
  });

  it("uses bounded exponential retry timing when the platform transport is unavailable", async () => {
    let clock = new Date("2026-08-24T08:00:00.000Z");
    const claim = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("platform unavailable"), { code: "provider_transport_error" }))
      .mockResolvedValue({ assignment: null });
    const runtime = createWorkerRuntime({
      config: { instanceId: "worker-1", capabilities: {}, requestedConcurrency: 1, stateDirectory: "/state" },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }), claim,
        reportEvent: vi.fn(), reportResult: vi.fn(), heartbeat: vi.fn(),
      },
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn() },
      prepareWorktree: vi.fn(), appServer: vi.fn(), now: () => clock,
    });

    await runtime.tick();
    clock = new Date("2026-08-24T08:00:00.999Z");
    await runtime.tick();
    clock = new Date("2026-08-24T08:00:01.000Z");
    await runtime.tick();

    expect(claim).toHaveBeenCalledTimes(2);
    expect(runtime.state()).toBe("idle");
  });
});

describe("Direct Worker LiveSession lifetime", () => {
  function directSessionRuntime(input: {
    isSessionActive?: (session: unknown, sessionId: string) => Promise<boolean>;
    close: () => Promise<void>;
    runtime?: {
      projectMcpServers?: Array<{
        id: string;
        name: string;
        transport: "streamable_http" | "stdio";
        [key: string]: unknown;
      }>;
      projectMcpEnvironment?: Record<string, string>;
    };
    appServerStart?: (input: import("./app-server-client").CodexAppServerStartInput) => Promise<void>;
  }) {
    return createWorkerRuntime({
      config: {
        instanceId: "worker-1",
        capabilities: {},
        requestedConcurrency: 1,
        stateDirectory: "/state",
        directSessionLivenessIntervalMs: 5,
      },
      api: {
        register: vi.fn().mockResolvedValue({ poolId: "a".repeat(32), sessionToken: "htwps_session" }),
        claim: vi.fn().mockResolvedValue({
          assignment: null,
          liveSession: {
            sessionId: "d".repeat(32),
            kind: "worker",
            projectId: "project_1",
            taskId: null,
            executionPolicy: "direct",
            relayUrl: `wss://www.humanthread.cn/live-session/execution?sessionId=${"d".repeat(32)}`,
            authorization: "lst1.payload.signature",
            initialCols: 120,
            initialRows: 36,
            runtime: {
              endpoint: "https://model.example.com/v1",
              apiKey: "worker-model-key",
              model: "gpt-5.6-sol",
              reasoningEffort: "high",
              ...input.runtime,
            },
          },
        }),
        reportEvent: vi.fn().mockResolvedValue(undefined),
        reportResult: vi.fn().mockResolvedValue(undefined),
        heartbeat: vi.fn().mockResolvedValue(undefined),
        ...(input.isSessionActive ? { isSessionActive: input.isSessionActive } : {}),
      } as never,
      outbox: { enqueue: vi.fn(), read: vi.fn().mockResolvedValue([]), acknowledge: vi.fn().mockResolvedValue(undefined) },
      prepareWorktree: vi.fn(),
      appServer: () => ({
        start: input.appServerStart ?? vi.fn().mockResolvedValue(undefined),
        request: vi.fn().mockResolvedValue({ thread: { id: "thread_direct_worker" } }),
        subscribe: vi.fn().mockReturnValue(() => undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        endpoint: () => "ws://127.0.0.1:32123",
      }),
      ensureDirectory: vi.fn().mockResolvedValue(undefined),
      // `wait()` only settles once the runtime closes the handle, so these tests
      // prove the runtime drove teardown rather than the test doing it.
      onDirectLiveSession: vi.fn().mockImplementation(async () => {
        let release: (() => void) | null = null;
        const stopped = new Promise<void>((resolve) => { release = resolve; });
        return {
          wait: () => stopped,
          close: async () => {
            await input.close();
            release?.();
          },
        };
      }),
    });
  }

  it("tears the TUI down once the platform session is no longer active", async () => {
    // Observed in production: a TUI outlived its ended session and held the
    // worker's only concurrency slot, so the worker looked idle while never
    // claiming again.
    let closed = false;
    const close = vi.fn(async () => { closed = true; });
    const isSessionActive = vi.fn().mockResolvedValue(false);
    const runtime = directSessionRuntime({ isSessionActive, close });

    await runtime.tick();
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 2_000 });

    expect(isSessionActive).toHaveBeenCalledWith(
      expect.objectContaining({ poolId: "a".repeat(32) }),
      "d".repeat(32),
    );
    await runtime.drain();
  });

  it("keeps the TUI alive while the platform session is still active", async () => {
    let closed = false;
    const close = vi.fn(async () => { closed = true; });
    const runtime = directSessionRuntime({
      isSessionActive: vi.fn().mockResolvedValue(true),
      close,
    });

    await runtime.tick();
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(closed).toBe(false);
  });

  it("does not poll liveness when the platform API cannot report it", async () => {
    let closed = false;
    const close = vi.fn(async () => { closed = true; });
    const runtime = directSessionRuntime({ close });

    await runtime.tick();
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Without the capability the runtime keeps the previous behaviour rather
    // than guessing that a live session is gone.
    expect(closed).toBe(false);
  });

  it("passes project MCP configuration and credentials to a taskless direct session", async () => {
    const start = vi.fn().mockResolvedValue(undefined);
    const projectMcpServers = [{
      id: "a".repeat(32),
      name: "lens",
      transport: "streamable_http" as const,
      url: "http://lens.internal/mcp",
      authMode: "bearer" as const,
      bearerTokenEnvVar: "HT_MCP_LENS_TOKEN",
      headerEnvVars: {},
      startupTimeoutSec: 30,
      toolTimeoutSec: 300,
      enabledTools: [],
      disabledTools: [],
    }];
    const runtime = directSessionRuntime({
      close: vi.fn().mockResolvedValue(undefined),
      runtime: {
        projectMcpServers,
        projectMcpEnvironment: { HT_MCP_LENS_TOKEN: "mcp-secret-value" },
      },
      appServerStart: start,
    });

    await runtime.tick();
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    await vi.waitFor(() => expect(runtime.state()).toBe("idle"), { timeout: 1_000 });

    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      projectMcpServers,
      runtimeEnvironment: { HT_MCP_LENS_TOKEN: "mcp-secret-value" },
    }));
  });
  it("会话附件落盘到任务目录，文件名做安全处理", async () => {
    const root = await mkdtemp(join(tmpdir(), "worker-attachments-"));
    const workspace = join(root, "workspace");
    await mkdir(workspace, { recursive: true });
    const written = await writeAssignmentAttachments({
      attachmentContents: [
        { id: "a1", name: "../../evil.txt", mimeType: "text/plain", contentBase64: Buffer.from("安全内容").toString("base64") },
        { id: "a2", name: "说明.md", mimeType: "text/markdown", contentBase64: Buffer.from("# 标题").toString("base64") },
      ],
    } as never, workspace);
    expect(written).toHaveLength(2);
    // 路径穿越被剔除：写入位置仍在 attachments/ 目录内。
    for (const file of written) expect(file.startsWith(join(workspace, "attachments"))).toBe(true);
    // 文件名只取基名：../../evil.txt 变成 evil.txt，不会写出任务目录。
    const names = written.map((file) => basename(file));
    expect(names).toContain("evil.txt");
    expect(names.every((name) => !name.includes("..") && !name.includes("/"))).toBe(true);
    const read = await readFile(join(workspace, "attachments", "说明.md"), "utf8");
    expect(read).toBe("# 标题");
    await rm(root, { recursive: true, force: true });
  });
});

describe("策略端点必须在两条解析路径上都不丢（HT100205）", () => {
  it("parseRecordedPlugin 保留 provisionedBaseUrl", async () => {
    const { parseRecordedPlugin } = await import("./worker-runtime");
    const plugin = {
      installationId: "b".repeat(32),
      installationVersionId: "c".repeat(32),
      packageVersionId: "d".repeat(32),
      packageId: "io.example.remote",
      version: "0.1.0",
      digest: `sha256:${"e".repeat(64)}`,
      publisherId: "acme",
      nodeType: "io.example.remote.call@1",
      entry: "dist/index.js",
      permissions: ["network.allowlisted"],
      credentialScopes: [],
      projectGrantId: "f".repeat(32),
      networkPolicy: "internet",
      provisionedBaseUrl: "https://api.example.com/hook",
      package: {
        objectKey: `plugin-packages/${"2".repeat(32)}.htplugin`,
        sizeBytes: 2048,
        archiveSha256: "1".repeat(64),
        provider: "s3",
        scanStatus: "pending_scan",
        expiresAt: "2026-10-27T02:00:00.000Z",
      },
    };
    const parsed = parseRecordedPlugin(plugin);
    // 这是 Worker 实际执行插件时走的解析路径，丢了端点就永远调不通外部 API。
    expect(parsed?.provisionedBaseUrl).toBe("https://api.example.com/hook");
  });

  it("未下发端点时保持缺失，不凭空生成", async () => {
    const { parseRecordedPlugin } = await import("./worker-runtime");
    const parsed = parseRecordedPlugin({
      installationId: "b".repeat(32), installationVersionId: "c".repeat(32),
      packageVersionId: "d".repeat(32), packageId: "io.example.remote", version: "0.1.0",
      digest: `sha256:${"e".repeat(64)}`, publisherId: "acme",
      nodeType: "io.example.remote.call@1", entry: "dist/index.js",
      permissions: ["network.allowlisted"], credentialScopes: [],
      projectGrantId: "f".repeat(32), networkPolicy: "internet",
      package: {
        objectKey: `plugin-packages/${"2".repeat(32)}.htplugin`, sizeBytes: 2048,
        archiveSha256: "1".repeat(64), provider: "s3", scanStatus: "pending_scan",
        expiresAt: "2026-10-27T02:00:00.000Z",
      },
    });
    expect(parsed?.provisionedBaseUrl).toBeUndefined();
  });
});
