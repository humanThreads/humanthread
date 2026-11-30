import { describe, expect, it, vi } from "vitest";

import { createKubernetesWorkerRuntime } from "./kubernetes";

describe("Kubernetes Worker runtime", () => {
  it("renders the frozen image supplied for this Worker start", async () => {
    const run = vi.fn(async () => ({ stdout: "", stderr: "" }));
    const runtime = createKubernetesWorkerRuntime({
      namespace: "humanthread",
      image: `registry.internal/worker@sha256:${"a".repeat(64)}`,
      dataClaim: "worker-data",
      gatewayEndpoint: "http://humanthread-local-gateway.humanthread.svc:43180",
      bootstrapTokenForSlot: () => `htboot_${"d".repeat(43)}`,
      run,
    });
    const image = `registry.internal/worker@sha256:${"b".repeat(64)}`;

    await runtime.start({
      slotId: "a".repeat(32),
      taskPath: "/data/humanthread/HT100001/",
      imageReference: image,
      imageDigest: image.split("@")[1],
      imageVersionId: "1".repeat(32),
      gatewaySession: {
        endpoint: "http://humanthread-local-gateway.humanthread.svc:43180",
        token: `htws_${"b".repeat(43)}`,
      },
    });

    const manifest = [...run.mock.calls].reverse().find(([args]) => args[0] === "apply")?.[1];
    expect(manifest).toContain(`image: ${image}`);
  });

  it("restarts the same Pod identity and mounts only the configured data claim", async () => {
    const run = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const runtime = createKubernetesWorkerRuntime({
      namespace: "humanthread",
      image: "harbor.internal/humanthread/worker@sha256:" + "a".repeat(64),
      dataClaim: "worker-data",
      gatewayEndpoint: "http://humanthread-local-gateway.humanthread.svc:43180",
      bootstrapTokenForSlot: () => `htboot_${"d".repeat(43)}`,
      run,
    });
    const slotId = "b".repeat(32);

    await runtime.restart({ slotId, taskPath: "/data/humanthread/HT100002/" });
    const args = run.mock.calls[0]![0] as string[];
    expect(args).toEqual(expect.arrayContaining([
      "rollout", "restart", `deployment/humanthread-worker-${slotId}`,
      "--namespace", "humanthread",
    ]));
    await runtime.start({
      slotId,
      taskPath: "/data/humanthread/HT100002/",
      gatewaySession: { endpoint: "http://humanthread-local-gateway.humanthread.svc:43180", token: `htws_${"c".repeat(43)}` },
    });
    expect(run.mock.calls[1]![0]).toEqual(expect.arrayContaining([
      "apply", "--filename=-",
      "--namespace", "humanthread",
    ]));
  });

  it("creates a restricted Worker workload with data, gateway and resource settings", async () => {
    const run = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const runtime = createKubernetesWorkerRuntime({
      namespace: "humanthread",
      image: "harbor.internal/humanthread/worker@sha256:" + "a".repeat(64),
      dataClaim: "worker-data",
      imagePullSecret: "harbor-registry",
      gatewayEndpoint: "http://humanthread-local-gateway.humanthread.svc:43180",
      bootstrapTokenForSlot: () => `htboot_${"d".repeat(43)}`,
      run,
    });
    const slotId = "b".repeat(32);

    await runtime.start({
      slotId,
      taskPath: "/data/humanthread/HT100002/",
      gatewaySession: { endpoint: "http://humanthread-local-gateway.humanthread.svc:43180", token: `htws_${"c".repeat(43)}` },
    });

    const secretArgs = run.mock.calls[0]![0] as string[];
    const secret = run.mock.calls[0]![1] as string;
    const args = run.mock.calls[1]![0] as string[];
    const manifest = run.mock.calls[1]![1] as string;
    expect(secretArgs).toEqual(["apply", "--namespace", "humanthread", "--filename=-", "--server-side"]);
    expect(secret).toContain("kind: Secret");
    // 引导令牌每槽位固定一条，不再随会话签发新增 Secret。
    expect(secret).toContain(`name: humanthread-worker-bootstrap-${slotId}`);
    expect(secret).toContain(`bootstrap-token: ${JSON.stringify(`htboot_${"d".repeat(43)}`)}`);
    expect(args).toEqual(expect.arrayContaining(["apply", "--filename=-", "--server-side"]));
    expect(manifest).toContain("persistentVolumeClaim:");
    expect(manifest).toContain("claimName: worker-data");
    expect(manifest).toContain("imagePullSecrets:");
    expect(manifest).toContain("name: harbor-registry");
    expect(manifest).not.toContain("HUMANTHREAD_GATEWAY_URL");
    expect(manifest).toContain("HT_GATEWAY_WORKER_BOOTSTRAP_TOKEN");
    expect(manifest).toContain(`name: humanthread-worker-bootstrap-${slotId}`);
    expect(manifest).toContain("key: bootstrap-token");
    // 不再挂载会话文件：集群里不保留可累积的会话凭证。
    expect(manifest).not.toContain("HT_GATEWAY_WORKER_SESSION_FILE");
    expect(manifest).not.toContain("subPath: session.json");
    expect(manifest).toContain("HUMANTHREAD_WORKER_TASK_PATH");
    expect(manifest).toContain("/data/humanthread/HT100002/");
    expect(manifest).toContain("readOnlyRootFilesystem: true");
    expect(manifest).toContain("runAsUser: 10001");
    expect(manifest).toContain("fsGroup: 10001");
    expect(manifest).toContain("name: HT_WORKER_STATE_DIR");
    expect(manifest).toContain("value: \"/data/.worker-state/");
    expect(manifest).toContain("mountPath: /tmp");
    expect(manifest).not.toContain("name: worker-state");
    expect(manifest).toContain("allowPrivilegeEscalation: false");
    expect(manifest).toContain("readinessProbe:");
    expect(manifest).toContain("automountServiceAccountToken: false");
  });

  it("deletes the per-slot bootstrap Secret with the Worker workload", async () => {
    const run = vi.fn().mockResolvedValue({ stdout: "", stderr: "" });
    const runtime = createKubernetesWorkerRuntime({
      namespace: "humanthread",
      image: "harbor.internal/humanthread/worker@sha256:" + "a".repeat(64),
      dataClaim: "worker-data",
      gatewayEndpoint: "http://humanthread-local-gateway.humanthread.svc:43180",
      bootstrapTokenForSlot: () => `htboot_${"d".repeat(43)}`,
      run,
    });

    await runtime.destroy({ slotId: "b".repeat(32), runtimeId: null });

    expect(run).toHaveBeenCalledWith([
      "delete", `deployment/humanthread-worker-${"b".repeat(32)}`,
      "secret", `humanthread-worker-bootstrap-${"b".repeat(32)}`,
      "--namespace", "humanthread", "--ignore-not-found",
    ]);
  });
});

describe("Kubernetes Worker project mounts", () => {
  it("injects registered PVC mounts for the task project", async () => {
    const run = vi.fn(async () => ({ stdout: "", stderr: "" }));
    const runtime = createKubernetesWorkerRuntime({
      namespace: "humanthread",
      image: `registry.internal/worker@sha256:${"a".repeat(64)}`,
      dataClaim: "worker-data",
      gatewayEndpoint: "http://humanthread-local-gateway.humanthread.svc:43180",
      bootstrapTokenForSlot: () => `htboot_${"e".repeat(43)}`,
      listProjectMounts: async (projectSlug) => projectSlug === "ht-demo"
        ? [{ targetPath: "/projects/ht-demo/main", writable: true, volume: { persistentVolumeClaim: { claimName: "project-ht-demo" } } }]
        : [],
      run,
    });

    await runtime.start({
      slotId: "c".repeat(32),
      taskPath: "/data/humanthread/HT100001/",
      projectSlug: "ht-demo",
      gatewaySession: {
        endpoint: "http://humanthread-local-gateway.humanthread.svc:43180",
        token: `htws_${"d".repeat(43)}`,
      },
    });

    const manifest = [...run.mock.calls].reverse().find(([args]) => args[0] === "apply")?.[1] ?? "";
    expect(manifest).toContain("mountPath: /projects/ht-demo/main");
    expect(manifest).toContain('"claimName":"project-ht-demo"');
    expect(manifest).toContain("readOnly: false");
  });
});
