import { readFile, stat } from "node:fs/promises";

import { describe, expect, it, vi } from "vitest";

import { createDockerWorkerRuntime } from "./docker";

describe("Docker Worker runtime", () => {
  it("creates the Worker from the frozen image rather than a cached runtime image", async () => {
    const run = vi.fn(async () => ({ stdout: "", stderr: "" }));
    const runtime = createDockerWorkerRuntime({
      image: `registry.internal/worker@sha256:${"a".repeat(64)}`,
      dataVolume: "worker-data",
      network: "humanthread-gateway",
      gatewayEndpoint: "http://humanthread-local-gateway:43180",
      run,
    });
    const image = `registry.internal/worker@sha256:${"b".repeat(64)}`;

    await runtime.start({
      slotId: "c".repeat(32),
      taskPath: "/data/humanthread/HT100001",
      imageReference: image,
      imageDigest: image.split("@")[1],
      imageVersionId: "1".repeat(32),
      gatewaySession: {
        endpoint: "http://humanthread-local-gateway:43180",
        token: `htws_${"d".repeat(43)}`,
      },
    });

    expect(run.mock.calls.map(([args]) => args)).toEqual(expect.arrayContaining([
      expect.arrayContaining([image]),
    ]));
  });

  it("mounts the JSON gateway session and joins the gateway Docker network", async () => {
    let mountedSession = "";
    let mountedMode = 0;
    const run = vi.fn(async (args: readonly string[]) => {
      if (args[0] === "cp") {
        mountedSession = await readFile(args[2]!, "utf8");
        mountedMode = (await stat(args[2]!)).mode & 0o777;
      }
      return { stdout: "", stderr: "" };
    });
    const runtime = createDockerWorkerRuntime({
      image: "registry.internal/humanthread/worker:0.1.6",
      dataVolume: "humanthread-data",
      network: "humanthread-gateway",
      gatewayEndpoint: "http://humanthread-local-gateway:43180",
      run,
    });
    const slotId = "a".repeat(32);

    await expect(runtime.start({
      slotId,
      taskPath: "/data/humanthread/HT100001/",
      gatewaySession: {
        endpoint: "http://humanthread-local-gateway:43180",
        token: `htws_${"a".repeat(43)}`,
      },
    }))
      .resolves.toEqual({ runtimeId: `humanthread-worker-${slotId}` });
    const createArgs = run.mock.calls[0]![0] as string[];
    const copyArgs = run.mock.calls[1]![0] as string[];
    const startArgs = run.mock.calls[2]![0] as string[];
    expect(createArgs).toEqual(expect.arrayContaining([
      "create", "--name", `humanthread-worker-${slotId}`,
      "--network", "humanthread-gateway",
      "--mount", "type=volume,source=humanthread-data,target=/data",
      "--env", "HT_GATEWAY_WORKER_SESSION_FILE=/run/humanthread-gateway-session.json",
      "registry.internal/humanthread/worker:0.1.6",
    ]));
    expect(copyArgs[0]).toBe("cp");
    expect(copyArgs[1]).toBe("--archive");
    expect(copyArgs[3]).toBe(`humanthread-worker-${slotId}:/run/humanthread-gateway-session.json`);
    expect(startArgs).toEqual(["start", `humanthread-worker-${slotId}`]);
    expect(createArgs.join(" ")).not.toContain("taskPath");
    expect(createArgs).not.toContain("--env-file");
    expect(run.mock.calls.flatMap(([args]) => args).join(" ")).not.toContain("htws_");
    expect(JSON.parse(mountedSession)).toEqual({
      endpoint: "http://humanthread-local-gateway:43180",
      token: `htws_${"a".repeat(43)}`,
    });
    expect(mountedMode).toBe(0o600);
  });

  it("rejects a session endpoint that does not match the configured gateway endpoint", async () => {
    const run = vi.fn();
    const runtime = createDockerWorkerRuntime({
      image: "registry.internal/humanthread/worker:0.1.6",
      dataVolume: "humanthread-data",
      network: "humanthread-gateway",
      gatewayEndpoint: "http://humanthread-local-gateway:43180",
      run,
    });

    await expect(runtime.start({
      slotId: "a".repeat(32),
      taskPath: "/data/humanthread/HT100001/",
      gatewaySession: {
        endpoint: "http://127.0.0.1:43180",
        token: `htws_${"a".repeat(43)}`,
      },
    })).rejects.toThrow(/endpoint/u);
    expect(run).not.toHaveBeenCalled();
  });

  it("removes a partially created container when session injection or startup fails", async () => {
    const run = vi.fn(async (args: readonly string[]) => {
      if (args[0] === "start") throw new Error("start failed");
      return { stdout: "", stderr: "" };
    });
    const runtime = createDockerWorkerRuntime({
      image: "registry.internal/humanthread/worker:0.1.6",
      dataVolume: "humanthread-data",
      network: "humanthread-gateway",
      gatewayEndpoint: "http://humanthread-local-gateway:43180",
      run,
    });
    const slotId = "a".repeat(32);

    await expect(runtime.start({
      slotId,
      taskPath: "/data/humanthread/HT100001/",
      gatewaySession: {
        endpoint: "http://humanthread-local-gateway:43180",
        token: `htws_${"a".repeat(43)}`,
      },
    })).rejects.toThrow("start failed");

    expect(run).toHaveBeenCalledWith(["rm", "--force", `humanthread-worker-${slotId}`]);
  });
});
