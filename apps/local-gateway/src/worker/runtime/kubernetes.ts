import { spawn } from "node:child_process";

import { renderGatewayWorkerSessionFile } from "./session-file";
import type { WorkerRuntimeBackend } from "./types";

export function createKubernetesWorkerRuntime(input: {
  namespace: string;
  image: string;
  dataClaim: string;
  imagePullSecret?: string;
  /** 历史日志共享卷：Worker 作为生产者需要可写挂载 /logs。 */
  logsClaim?: string;
  gatewayEndpoint?: string;
  /** 取槽位长期引导令牌；由 runtime 提供，用于取代会话 Secret 挂载。 */
  bootstrapTokenForSlot?: (slotId: string) => string;
  listProjectMounts?: (projectSlug: string) => Promise<readonly {
    targetPath: string;
    writable: boolean;
    volume?: Record<string, unknown>;
  }[]>;
  run?: (args: readonly string[], stdin?: string) => Promise<{ stdout: string; stderr: string }>;
}): WorkerRuntimeBackend {
  const deployment = (slotId: string) => `humanthread-worker-${slotId}`;
  const execute = input.run ?? (async (args, stdin) => runKubectl(args, stdin));
  return {
    async start({ slotId, taskPath, projectSlug, imageReference, imageDigest, gatewaySession }) {
      if (!input.gatewayEndpoint) {
        throw new Error("Kubernetes Worker runtime requires a gateway endpoint");
      }
      if (!gatewaySession) {
        throw new Error("Kubernetes Worker runtime requires a gateway session");
      }
      if (gatewaySession.endpoint !== input.gatewayEndpoint) {
        throw new Error("Kubernetes Worker session endpoint does not match the configured endpoint");
      }
      // 引导令牌每槽位一条且长期稳定：写入固定 Secret，Pod 重建时复用，
      // 不会像会话令牌那样每次签发都新增集群凭证。
      const bootstrapToken = input.bootstrapTokenForSlot?.(slotId);
      if (!bootstrapToken) throw new Error("Kubernetes Worker bootstrap token is unavailable");
      await applyWorkerBootstrapSecret(execute, input.namespace, slotId, bootstrapToken);
      const projectMounts = projectSlug && input.listProjectMounts
        ? (await input.listProjectMounts(projectSlug)).filter((mount) => mount.volume !== undefined)
        : [];
      const manifest = renderWorkerDeployment({
        slotId,
        namespace: input.namespace,
        image: frozenImage(imageReference, imageDigest, input.image),
        dataClaim: input.dataClaim,
        ...(input.imagePullSecret ? { imagePullSecret: input.imagePullSecret } : {}),
        ...(input.logsClaim ? { logsClaim: input.logsClaim } : {}),
        gatewayEndpoint: input.gatewayEndpoint,
        taskPath,
        projectMounts,
        bootstrapSecretName: workerBootstrapSecret(slotId),
        sessionFileKey: "session.json",
      });
      await execute(
        ["apply", "--namespace", input.namespace, "--filename=-", "--server-side"],
        manifest,
      );
      return { runtimeId: deployment(slotId) };
    },
    async restart({ slotId }) {
      await execute(["rollout", "restart", `deployment/${deployment(slotId)}`, "--namespace", input.namespace]);
      return { runtimeId: deployment(slotId) };
    },
    async destroy({ slotId }) {
      await execute(["delete", `deployment/${deployment(slotId)}`, "secret", workerBootstrapSecret(slotId), "--namespace", input.namespace, "--ignore-not-found"]);
    },
  };
}

function frozenImage(
  imageReference: string | undefined,
  imageDigest: string | undefined,
  fallback: string,
): string {
  if (imageReference === undefined && imageDigest === undefined) return fallback;
  if (!imageReference
    || !imageDigest
    || !/^[^\s]+@sha256:[a-f0-9]{64}$/u.test(imageReference)
    || !imageReference.endsWith(`@${imageDigest}`)) {
    throw new Error("Kubernetes Worker image must use the frozen immutable digest");
  }
  return imageReference;
}

function workerBootstrapSecret(slotId: string): string {
  return `humanthread-worker-bootstrap-${slotId}`;
}

async function applyWorkerBootstrapSecret(
  execute: (args: readonly string[], stdin?: string) => Promise<{ stdout: string; stderr: string }>,
  namespace: string,
  slotId: string,
  bootstrapToken: string,
): Promise<void> {
  if (!/^htboot_[A-Za-z0-9_-]{20,}$/u.test(bootstrapToken)) {
    throw new Error("Kubernetes Worker bootstrap token is invalid");
  }
  const manifest = `apiVersion: v1
kind: Secret
metadata:
  name: ${workerBootstrapSecret(slotId)}
  namespace: ${namespace}
type: Opaque
stringData:
  bootstrap-token: ${JSON.stringify(bootstrapToken)}
`;
  await execute(["apply", "--namespace", namespace, "--filename=-", "--server-side"], manifest);
}

async function runKubectl(args: readonly string[], stdin?: string): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("kubectl", [...args], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`kubectl exited with code ${code ?? "unknown"}: ${stderr.slice(0, 500)}`));
    });
    child.stdin.end(stdin ?? "");
  });
}

export function renderWorkerDeployment(input: {
  slotId: string;
  namespace: string;
  image: string;
  dataClaim: string;
  imagePullSecret?: string;
  /**
   * 历史日志共享卷（设计约定 /logs）。Worker 是日志生产者，
   * 这里挂的是同一份只读索引源，网关只读、Worker 可写。
   */
  logsClaim?: string;
  gatewayEndpoint: string;
  taskPath: string;
  projectMounts?: readonly { targetPath: string; writable: boolean; volume?: Record<string, unknown> }[];
  /** 引导令牌 Secret：每槽位一条长期令牌，不随会话签发增长。 */
  bootstrapSecretName: string;
  /** 取该槽位的长期引导令牌（不存在时由 runtime 创建）。 */
  bootstrapTokenForSlot?: (slotId: string) => string;
  sessionFileKey: string;
}): string {
  if (!/^[a-f0-9]{32}$/u.test(input.slotId)) {
    throw new Error("Kubernetes Worker slot ID is invalid");
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(input.namespace)) {
    throw new Error("Kubernetes Worker namespace is invalid");
  }
  if (!/^[^\s]+@sha256:[a-f0-9]{64}$/u.test(input.image)) {
    throw new Error("Kubernetes Worker image must use a pinned digest");
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(input.dataClaim)) {
    throw new Error("Kubernetes Worker data claim is invalid");
  }
  if (input.imagePullSecret !== undefined
    && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(input.imagePullSecret)) {
    throw new Error("Kubernetes Worker image pull secret is invalid");
  }
  if (!/^https?:\/\/[^\s]+$/u.test(input.gatewayEndpoint)) {
    throw new Error("Kubernetes Worker gateway endpoint is invalid");
  }
  if (!/^\/data\/(?:[a-z0-9-]+\/)?[A-Z][A-Z0-9]{1,31}\d+\/?$/u.test(input.taskPath)) {
    throw new Error("Kubernetes Worker task path is invalid");
  }
  const projectMounts = (input.projectMounts ?? []).map((mount, index) => {
    if (!/^\/projects\/[a-z0-9][a-z0-9-]{0,62}\/[a-z0-9][a-z0-9-]{0,62}$/u.test(mount.targetPath)) {
      throw new Error("Kubernetes Worker project mount path is invalid");
    }
    if (!mount.volume || typeof mount.volume !== "object") {
      throw new Error("Kubernetes Worker project mount volume is invalid");
    }
    return { ...mount, volumeName: `project-mount-${index}` };
  });
  if (input.logsClaim !== undefined && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(input.logsClaim)) {
    throw new Error("Kubernetes Worker logs claim is invalid");
  }
  const name = `humanthread-worker-${input.slotId}`;
  return `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
  namespace: ${input.namespace}
  labels:
    app.kubernetes.io/name: humanthread-worker
    humanthread.cn/worker-slot: ${input.slotId}
spec:
  replicas: 1
  strategy:
    type: Recreate
  selector:
    matchLabels:
      app.kubernetes.io/name: humanthread-worker
      humanthread.cn/worker-slot: ${input.slotId}
  template:
    metadata:
      labels:
        app.kubernetes.io/name: humanthread-worker
        humanthread.cn/worker-slot: ${input.slotId}
    spec:
      ${input.imagePullSecret ? `imagePullSecrets:\n        - name: ${input.imagePullSecret}` : ""}
      automountServiceAccountToken: false
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
        runAsGroup: 10001
        fsGroup: 10001
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: worker
          image: ${input.image}
          imagePullPolicy: IfNotPresent
          env:
            - name: HUMANTHREAD_WORKER_TASK_PATH
              value: ${JSON.stringify(input.taskPath)}
            - name: HT_WORKER_STATE_DIR
              value: ${JSON.stringify(`/data/.worker-state/${input.slotId}`)}
            - name: HT_PACKS_ROOT
              value: /data/packs
            - name: HT_CODEX_TOOLCHAIN_ROOT
              value: /data/toolchains
            - name: HT_DSH_TOOLCHAIN_ROOT
              value: /data/toolchains
            - name: HT_ENV_CONFIG_ROOT
              value: /data/env
            ${input.logsClaim ? `- name: HUMANTHREAD_WORKER_LOGS_ROOT
              value: /logs
            - name: HT_WORKER_LOGS_ROOT
              value: /logs` : ""}
            - name: HT_GATEWAY_WORKER_ENDPOINT
              value: ${JSON.stringify(input.gatewayEndpoint)}
            - name: HT_GATEWAY_WORKER_BOOTSTRAP_TOKEN
              valueFrom:
                secretKeyRef:
                  name: ${input.bootstrapSecretName}
                  key: bootstrap-token
          readinessProbe:
            exec:
              command: ["sh", "-c", "test -d /data"]
            periodSeconds: 10
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          volumeMounts:
            - name: worker-data
              mountPath: /data
            - name: worker-tmp
              mountPath: /tmp
            - name: worker-home
              mountPath: /home/humanthread
            ${input.logsClaim ? `- name: worker-logs
              mountPath: /logs` : ""}
            ${projectMounts.map((mount) => `- name: ${mount.volumeName}
              mountPath: ${mount.targetPath}
              readOnly: ${mount.writable ? "false" : "true"}`).join("\n            ")}
      volumes:
        - name: worker-data
          persistentVolumeClaim:
            claimName: ${input.dataClaim}
        - name: worker-tmp
          emptyDir: {}
        - name: worker-home
          emptyDir: {}
        ${input.logsClaim ? `- name: worker-logs
          persistentVolumeClaim:
            claimName: ${input.logsClaim}` : ""}
        ${projectMounts.map((mount) => `- ${JSON.stringify({ name: mount.volumeName, ...mount.volume })}`).join("\n        ")}
`;
}
