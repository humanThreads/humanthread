import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";

import {
  collectWorkerReviewArtifacts,
  createWorkerRejectionGuard,
  createWorkerService,
  workerRegistrationCapabilities,
  workerRegistrationObservations,
  workerRuntimeMetadata,
} from "./worker-service";
import { createWorkerCodexTuiHost } from "./live-session-tui";
import { modelProviderArguments } from "./app-server-client";

describe("resident Linux Worker service", () => {
  it("keeps assignment Git identity when preparing a real worktree", async () => {
    const root = await mkdtemp(join(tmpdir(), "ht-service-git-"));
    const git = async (...args: string[]) => (await promisify(execFile)("git", args, { cwd: root })).stdout.trim();
    try {
      await git("init", "--initial-branch=main", "seed");
      await writeFile(join(root, "seed/README.md"), "source");
      await git("-C", "seed", "add", ".");
      await git("-C", "seed", "-c", "user.name=Seed", "-c", "user.email=seed@example.com", "commit", "-m", "base");
      let runtimeDependencies!: Parameters<typeof import("./worker-runtime").createWorkerRuntime>[0];
      createWorkerService({ platformUrl: "https://example.com", poolToken: "test", stateDirectory: join(root, "state"), environment: { PATH: process.env.PATH } }, {
        createRuntimeWithDependencies: (value) => { runtimeDependencies = value; return { tick: vi.fn(), drain: vi.fn(), state: () => "idle" } as never; },
      });
      const prepared = await runtimeDependencies.prepareWorktree({ agentRunId: "run_1", repository: { url: `file://${join(root, "seed")}`, branch: "main", branchPolicy: { allowedBranches: ["main"] } }, environment: { GIT_AUTHOR_NAME: "Task Author", GIT_AUTHOR_EMAIL: "task@example.com", GIT_COMMITTER_NAME: "Task Author", GIT_COMMITTER_EMAIL: "task@example.com" } });
      expect(typeof prepared).toBe("object");
      expect((prepared as { gitEnvironment: Record<string, string> }).gitEnvironment.GIT_AUTHOR_NAME).toBe("Task Author");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("subscribes the TUI host to app-server output deltas", async () => {
    const listeners = new Set<(message: { method: string; params: unknown }) => void>();
    const sessionId = "d".repeat(32);
    const host = createWorkerCodexTuiHost({
      client: {
        endpoint: () => "ws://127.0.0.1:1234",
        request: vi.fn(async (method: string) => method === "thread/start" ? { thread: { id: "thread_1" } } : {}),
        subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
      },
      codexHome: "/state/codex/x",
    });

    const onOutput = vi.fn();
    await host.spawn({
      handle: `worker-tui:${sessionId}`,
      threadId: "thread_1",
      cwd: "/state/direct-sessions/x",
      onOutput,
      onExit: vi.fn(),
    });

    // PTY bytes only arrive as process/outputDelta notifications. Without this
    // subscription the Relay reports an online target while the terminal stays
    // permanently blank.
    expect(listeners.size).toBeGreaterThan(0);
    for (const listener of listeners) {
      listener({
        method: "process/outputDelta",
        params: { processHandle: `worker-tui:${sessionId}`, deltaBase64: Buffer.from("tui output").toString("base64") },
      });
    }
    await vi.waitFor(() => expect(onOutput).toHaveBeenCalledOnce());
    expect(Buffer.from(onOutput.mock.calls[0]![0]).toString()).toBe("tui output");
  });

  it("drains the current runtime and stops polling for new assignments", async () => {
    const runtime = {
      tick: vi.fn().mockResolvedValue(undefined),
      drain: vi.fn().mockResolvedValue(undefined),
      state: vi.fn().mockReturnValue("idle"),
    };
    const service = createWorkerService({
      platformUrl: "https://www.humanthread.cn",
      poolToken: "htwp_bootstrap_value",
      stateDirectory: "/state",
      pollIntervalMs: 1,
    }, { createRuntime: () => runtime, log: vi.fn() });

    service.start();
    await vi.waitFor(() => expect(runtime.tick).toHaveBeenCalled());
    await service.stop();
    const ticksAtStop = runtime.tick.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(runtime.drain).toHaveBeenCalledOnce();
    expect(runtime.tick).toHaveBeenCalledTimes(ticksAtStop);
  });

  it("keeps polling after a transient runtime failure", async () => {
    const runtime = {
      tick: vi.fn()
        .mockRejectedValueOnce(Object.assign(new Error("platform temporarily unavailable"), { code: "provider_transport_error" }))
        .mockResolvedValue(undefined),
      drain: vi.fn().mockResolvedValue(undefined),
      state: vi.fn().mockReturnValue("idle"),
    };
    const logs: Array<Record<string, unknown>> = [];
    const service = createWorkerService({
      platformUrl: "https://www.humanthread.cn",
      poolToken: "htwp_bootstrap_value",
      stateDirectory: "/state",
      pollIntervalMs: 1,
    }, { createRuntime: () => runtime, log: (entry) => logs.push(entry) });

    service.start();
    await vi.waitFor(() => expect(runtime.tick.mock.calls.length).toBeGreaterThanOrEqual(2));
    await service.stop();

    expect(logs).toContainEqual(expect.objectContaining({
      event: "worker.service.tick_failed",
      code: "provider_transport_error",
    }));
  });

  it("serves secret-free liveness and readiness from the resident runtime state", async () => {
    const runtime = {
      tick: vi.fn().mockResolvedValue(undefined),
      drain: vi.fn().mockResolvedValue(undefined),
      state: vi.fn().mockReturnValue("idle"),
    };
    const service = createWorkerService({
      platformUrl: "https://www.humanthread.cn",
      poolToken: "htwp_bootstrap_value",
      stateDirectory: "/state",
      healthPort: 0,
    }, { createRuntime: () => runtime, log: vi.fn() });

    await service.start();
    const address = service.healthAddress();
    expect(address).not.toBeNull();
    const liveness = await fetch(`http://127.0.0.1:${address!.port}/healthz`);
    const readiness = await fetch(`http://127.0.0.1:${address!.port}/readyz`);

    await expect(liveness.json()).resolves.toEqual({ status: "ok" });
    await expect(readiness.json()).resolves.toEqual({ ready: true, state: "idle" });
    expect(readiness.status).toBe(200);
    expect(JSON.stringify(await (await fetch(`http://127.0.0.1:${address!.port}/readyz`)).json())).not.toContain("htwp_bootstrap_value");
    await service.stop();
  });

  it("keeps liveness available while reporting degraded and offline Workers as unready", async () => {
    const runtime = {
      tick: vi.fn().mockResolvedValue(undefined),
      drain: vi.fn().mockResolvedValue(undefined),
      state: vi.fn().mockReturnValue("degraded"),
    };
    const service = createWorkerService({
      platformUrl: "https://www.humanthread.cn",
      poolToken: "htwp_bootstrap_value",
      stateDirectory: "/state",
      healthPort: 0,
    }, { createRuntime: () => runtime, log: vi.fn() });

    await service.start();
    const port = service.healthAddress()!.port;
    const liveness = await fetch(`http://127.0.0.1:${port}/healthz`);
    const readiness = await fetch(`http://127.0.0.1:${port}/readyz`);

    expect(liveness.status).toBe(200);
    expect(readiness.status).toBe(503);
    await expect(readiness.json()).resolves.toEqual({ ready: false, state: "degraded" });
    await service.stop();
  });

  it("keeps the Worker unready while registration is still in progress", async () => {
    const runtime = {
      tick: vi.fn().mockResolvedValue(undefined),
      drain: vi.fn().mockResolvedValue(undefined),
      state: vi.fn().mockReturnValue("registering"),
    };
    const service = createWorkerService({
      platformUrl: "https://www.humanthread.cn",
      poolToken: "htwp_bootstrap_value",
      stateDirectory: "/state",
      healthPort: 0,
    }, { createRuntime: () => runtime, log: vi.fn() });

    await service.start();
    const readiness = await fetch(`http://127.0.0.1:${service.healthAddress()!.port}/readyz`);

    expect(readiness.status).toBe(503);
    await expect(readiness.json()).resolves.toEqual({ ready: false, state: "registering" });
    await service.stop();
  });

  it("emits secret-free structured lifecycle logs", async () => {
    const logs: Array<Record<string, unknown>> = [];
    const runtime = {
      tick: vi.fn().mockResolvedValue(undefined),
      drain: vi.fn().mockResolvedValue(undefined),
      state: vi.fn().mockReturnValue("idle"),
    };
    const service = createWorkerService({
      platformUrl: "https://www.humanthread.cn",
      poolToken: "htwp_bootstrap_value",
      stateDirectory: "/state",
      healthPort: 0,
    }, { createRuntime: () => runtime, log: (entry) => logs.push(entry) });

    await service.start();
    await vi.waitFor(() => expect(logs).toContainEqual(expect.objectContaining({ event: "worker.service.started", state: "idle" })));
    await service.stop();

    expect(logs).toContainEqual(expect.objectContaining({ event: "worker.service.stopped", state: "idle" }));
    expect(JSON.stringify(logs)).not.toContain("htwp_bootstrap_value");
    expect(JSON.stringify(logs)).not.toContain("https://www.humanthread.cn");
  });

  it("registers the declared environment configuration version as non-sensitive Worker metadata", () => {
    expect(workerRegistrationCapabilities({
      HT_ENVIRONMENT_CONFIG_VERSION: "7",
      HT_WORKER_CAPABILITIES: '{"workspace":true}',
    })).toEqual({
      capabilities: { codex: true, workspace: true, humanthreadEnvironmentConfigurationVersion: 7 },
      pluginCapabilities: [],
    });
  });

  it("registers explicit resource and network observations", () => {
    expect(workerRegistrationObservations({
      HT_WORKER_RESOURCES: JSON.stringify({ cpu: 8, memoryMb: 16_384, gpu: 1, diskMb: 102_400 }),
      HT_WORKER_ASSET_KINDS: JSON.stringify(["text", "image", "video"]),
      HT_WORKER_SECRET_SCOPES: JSON.stringify(["project", "company"]),
      HT_WORKER_NETWORK_POLICIES: JSON.stringify([{
        engine: "linux_netns",
        network: "allowlisted",
        targets: [{ host: "models.internal.example", port: 443, protocol: "https" }],
      }]),
    })).toEqual({
      resources: { cpu: 8, memoryMb: 16_384, gpu: 1, diskMb: 102_400 },
      assetKinds: ["image", "text", "video"],
      secretScopes: ["company", "project"],
      networkPolicies: [{
        engine: "linux_netns",
        network: "allowlisted",
        targets: [{ host: "models.internal.example", port: 443, protocol: "https" }],
      }],
    });
  });

  it("advertises every provider the image can execute", () => {
    expect(workerRegistrationCapabilities({
      HT_WORKER_PROVIDERS: "codex,deepseek,claude",
      HT_WORKER_CAPABILITIES: '{"workspace":true}',
    })).toEqual({
      capabilities: {
        codex: true,
        deepseek: true,
        claude: true,
        workspace: true,
      },
      pluginCapabilities: [],
    });
  });

  it("normalizes declared plugin capabilities and rejects conflicting package digests", () => {
    const plugin = {
      packageId: "io.humanthread.examples.video-trim",
      version: "0.1.0",
      digest: `sha256:${"a".repeat(64)}`,
      nodeType: "io.humanthread.examples.video.trim@1",
      protocolVersion: 1,
      isolation: [{ engine: "linux_netns", network: "none", healthy: true }],
      healthy: true,
    };
    expect(workerRegistrationCapabilities({
      HT_WORKER_CAPABILITIES: JSON.stringify({ pluginCapabilities: [plugin] }),
    })).toEqual({
      capabilities: { codex: true },
      pluginCapabilities: [plugin],
    });
    expect(() => workerRegistrationCapabilities({
      HT_WORKER_CAPABILITIES: JSON.stringify({
        pluginCapabilities: [plugin, { ...plugin, digest: `sha256:${"b".repeat(64)}` }],
      }),
    })).toThrow(expect.objectContaining({ code: "invalid_arguments" }));
  });

  it("fails closed for an unknown or empty provider declaration", () => {
    expect(() => workerRegistrationCapabilities({ HT_WORKER_PROVIDERS: "codex,openai" }))
      .toThrow(expect.objectContaining({ code: "invalid_arguments" }));
    expect(() => workerRegistrationCapabilities({ HT_WORKER_PROVIDERS: "," }))
      .toThrow(expect.objectContaining({ code: "invalid_arguments" }));
  });

  it("marks Kubernetes registrations with the task group used by the replica set", () => {
    expect(workerRuntimeMetadata({
      HT_WORKER_RUNTIME: "kubernetes",
      HT_WORKER_POOL_NAME: "ht-agnet",
    })).toEqual({ runtime: "kubernetes", taskGroupName: "ht-agnet" });
  });
});

describe("worker process rejection guard", () => {
  it("records an escaped rejection as structured evidence instead of crashing", () => {
    const listeners = new Map<string, (reason: unknown) => void>();
    const target = {
      on(event: string, listener: (reason: unknown) => void) { listeners.set(event, listener); return target; },
      off(event: string) { listeners.delete(event); return target; },
    };
    const log = vi.fn();
    const dispose = createWorkerRejectionGuard({
      target,
      log,
      now: () => new Date("2026-09-25T00:00:00.000Z"),
    });

    const escaped = Object.assign(new Error("Relay connection is offline"), { code: "internal_connector_offline" });
    expect(() => listeners.get("unhandledRejection")?.(escaped)).not.toThrow();
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      event: "worker.unhandled_rejection",
      state: "degraded",
      timestamp: "2026-09-25T00:00:00.000Z",
      code: "internal_connector_offline",
      message: "Relay connection is offline",
    }));

    dispose();
    expect(listeners.has("unhandledRejection")).toBe(false);
  });

  it("redacts non-error rejection values", () => {
    const listeners = new Map<string, (reason: unknown) => void>();
    const target = {
      on(event: string, listener: (reason: unknown) => void) { listeners.set(event, listener); return target; },
      off(event: string) { listeners.delete(event); return target; },
    };
    const log = vi.fn();
    createWorkerRejectionGuard({ target, log });

    listeners.get("unhandledRejection")?.("htwp_secret_token_value");

    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      code: "unhandled_rejection",
      message: "Worker encountered an unexpected rejection",
    }));
  });
});

describe("Worker TUI provider configuration", () => {
  it("passes the worker model provider to the TUI so it never shows the ChatGPT login screen", () => {
    const args = modelProviderArguments("https://usapi.mircosoft.cn");

    // The TUI is a second `codex` process: without the same provider config it
    // ignores the app-server endpoint's provider and renders a login prompt.
    expect(args).toContain('model_provider="humanthread_linux_worker"');
    expect(args.join(" ")).toContain("usapi.mircosoft.cn");
    expect(args).toEqual(expect.arrayContaining(["--config", 'model_reasoning_summary="none"']));
    // Credentials stay with the app-server; the TUI only needs the endpoint.
    expect(args.join(" ")).not.toContain("sk-");
  });
});

describe("Worker review Artifact collection", () => {
  it("collects only review HTML pages from generated/reviews", async () => {
    const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = await mkdtemp(join(tmpdir(), "ht-worker-reviews-"));
    try {
      await mkdir(join(root, "generated/reviews/nested"), { recursive: true });
      await mkdir(join(root, "generated/reports"), { recursive: true });
      await writeFile(join(root, "generated/reviews/chapter-plan.html"), "<html>plan</html>");
      await writeFile(join(root, "generated/reviews/nested/audit.htm"), "<html>audit</html>");
      await writeFile(join(root, "generated/reviews/notes.txt"), "not html");
      await writeFile(join(root, "generated/reviews/empty.html"), "");
      await writeFile(join(root, "generated/reports/other.html"), "<html>other</html>");

      await expect(collectWorkerReviewArtifacts(root)).resolves.toEqual([
        { relativePath: "generated/reviews/chapter-plan.html", content: "<html>plan</html>" },
        { relativePath: "generated/reviews/nested/audit.htm", content: "<html>audit</html>" },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("returns no Artifacts when the workspace has no review directory", async () => {
    await expect(collectWorkerReviewArtifacts("/nonexistent-humanthread-workspace")).resolves.toEqual([]);
  });
});
