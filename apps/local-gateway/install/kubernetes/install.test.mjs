import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { test } from "node:test";

const installerPath = new URL("./install.sh", import.meta.url).pathname;
const installer = await readFile(installerPath, "utf8");
const installerCode = installer.replace(/^\s*#.*$/gmu, "");

test("only renders Kubernetes resources and never takes over the cluster", () => {
  assert.match(installer, /--output-dir/u);
  assert.match(installer, /kustomization\.yaml/u);
  assert.doesNotMatch(installerCode, /kubectl apply/u);
  assert.doesNotMatch(installerCode, /kubectl create/u);
  assert.doesNotMatch(installerCode, /kubectl delete/u);
  assert.doesNotMatch(installerCode, /kubectl rollout/u);
  assert.doesNotMatch(installerCode, /kubectl patch/u);
  assert.doesNotMatch(installerCode, /kubectl replace/u);
  assert.match(installer, /humanthread_gateway_kubernetes_manifests_rendered/u);
  assert.match(installer, /kubectl apply -k/u);
});

test("renders an opt-in ingress and namespace-scoped RBAC only", () => {
  assert.match(installer, /INGRESS_ENABLED=0/u);
  assert.match(installer, /--ingress-enabled/u);
  assert.match(installer, /ingressClassName: \$\{INGRESS_CLASS\}/u);
  assert.match(installer, /invalid_ingress_class/u);
  assert.doesNotMatch(installer, /gateway-\$\{HA_GROUP_REF\}\.lucky37\.cn/u);
  assert.match(installer, /kind: Role/u);
  assert.doesNotMatch(installer, /kind: ClusterRole|kind: ClusterRoleBinding/u);
  assert.match(installer, /resources: \["deployments"\]/u);
  assert.match(installer, /resources: \["persistentvolumeclaims"\]/u);
});

test("reads the one-time binding token only from stdin", () => {
  assert.match(installer, /IFS= read -r BINDING_TOKEN/u);
  assert.match(installer, /binding_token_required_on_stdin/u);
  assert.match(installer, /binding_token_missing/u);
  assert.match(installer, /--binding-token-stdin/u);
  assert.match(installer, /binding_token_ref_not_supported/u);
  assert.match(installer, /binding_token_in_arguments/u);
  assert.doesNotMatch(installer, /--binding-token(?:[ =]|$)/u);
  assert.doesNotMatch(installer, /--from-literal/u);
  assert.match(installer, /chmod 0600/u);
});

test("fails closed when generated ConfigMap/Secret content cannot be read back", () => {
  assert.match(installer, /gateway_manifest_readback_failed/u);
  assert.match(installer, /gateway_configmap_readback_failed/u);
  assert.match(installer, /gateway_secret_readback_failed/u);
  assert.match(installer, /--verify-cluster/u);
  assert.match(installer, /SETTINGS_CONFIGMAP="humanthread-gateway-settings"/u);
  assert.match(installer, /kubectl get configmap "\$SETTINGS_CONFIGMAP"/u);
  assert.match(installer, /kubectl get secret/u);
});

test("reports a missing option value as a clean argument error", async () => {
  const root = await mkdtemp(join(tmpdir(), "humanthread-k8s-generate-missing-argument-"));
  try {
    const fixture = await installFixture(root);
    const result = await runInstaller(root, fixture.bin, ["--output-dir"], { stdin: fixture.token });
    assert.equal(result.code, 2);
    assert.equal(result.stderr, "missing_argument_output_dir\n");
    assert.equal(await pathExists(fixture.outputDir), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects mismatched digests and invalid namespaces before rendering anything", async () => {
  const root = await mkdtemp(join(tmpdir(), "humanthread-k8s-generate-negative-"));
  try {
    const fixture = await installFixture(root);

    {
      const token = `htgw_${"a".repeat(43)}`;
      const args = validArguments(root, token);
      args[args.indexOf("--image-reference") + 1] = `registry.internal/gateway@sha256:${"d".repeat(64)}`;
      const result = await runInstaller(root, fixture.bin, args, { stdin: token });
      assert.equal(result.code, 2);
      assert.equal(result.stderr, "image_reference_digest_mismatch\n");
      assert.equal(await pathExists(fixture.outputDir), false);
    }
    {
      const result = await runInstaller(
        root,
        fixture.bin,
        [...validArguments(root, `htgw_${"b".repeat(43)}`), "--namespace", "HumanThread/Prod"],
        { stdin: `htgw_${"b".repeat(43)}` },
      );
      assert.equal(result.code, 2);
      assert.equal(result.stderr, "invalid_namespace\n");
      assert.equal(await pathExists(fixture.outputDir), false);
      assert.equal(await readFile(join(fixture.markers, "kubectl.log"), "utf8").catch(() => null), null);
    }
    {
      const result = await runInstaller(
        root,
        fixture.bin,
        [...validArguments(root, `htgw_${"c".repeat(43)}`), "--ingress-class", "Bad/Class"],
        { stdin: `htgw_${"c".repeat(43)}` },
      );
      assert.equal(result.code, 2);
      assert.equal(result.stderr, "invalid_ingress_class\n");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("renders manifests with a protected Secret, hardened Deployment and lucky37 Ingress", async () => {
  const root = await mkdtemp(join(tmpdir(), "humanthread-k8s-generate-success-"));
  try {
    const fixture = await installFixture(root);
    const token = `htgw_${"h".repeat(43)}`;
    const result = await runInstaller(root, fixture.bin, validArguments(root, token), { stdin: token });

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /humanthread_gateway_kubernetes_manifests_rendered/u);
    assert.match(result.stdout, /kubectl apply -k/u);
    assert.match(result.stdout, /remove Secret humanthread-gateway-binding-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/u);
    assert.doesNotMatch(result.stdout, new RegExp(token, "u"));
    assert.doesNotMatch(result.stderr, new RegExp(token, "u"));
    assert.equal(await readFile(join(fixture.markers, "kubectl.log"), "utf8").catch(() => null), null);

    const files = (await readdir(fixture.outputDir)).sort();
    assert.deepEqual(files, [
      "00-namespace.yaml",
      "01-rbac.yaml",
      "02-configmap.yaml",
      "03-secret.yaml",
      "04-pvc.yaml",
      "05-deployment.yaml",
      "06-service.yaml",
      "07-ingress.yaml",
      "kustomization.yaml",
    ]);

    const secret = await readFile(join(fixture.outputDir, "03-secret.yaml"), "utf8");
    assert.equal((await stat(join(fixture.outputDir, "03-secret.yaml"))).mode & 0o777, 0o600);
    assert.match(secret, /namespace: humanthread-gateway/u);
    assert.match(secret, /binding-token: [A-Za-z0-9+/=]+/u);
    assert.doesNotMatch(secret, new RegExp(token, "u"));
    const encoded = Buffer.from(token).toString("base64");
    assert.ok(secret.includes(`binding-token: ${encoded}`), "secret must carry the base64 token from stdin");

    const configmap = await readFile(join(fixture.outputDir, "02-configmap.yaml"), "utf8");
    assert.match(configmap, /HUMANTHREAD_GATEWAY_HA_GROUP_REF: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"/u);
    assert.match(configmap, /HUMANTHREAD_GATEWAY_INSTALLATION_ID: "installation-fixture"/u);
    assert.match(configmap, /HUMANTHREAD_GATEWAY_BINDING_TOKEN_REF: "stdin"/u);
    assert.match(configmap, /HUMANTHREAD_GATEWAY_BINDING_TOKEN_FILE: \/run\/humanthread-gateway-input\/binding-token/u);
    assert.doesNotMatch(configmap, /HUMANTHREAD_GATEWAY_BINDING_TOKEN:/u);
    assert.doesNotMatch(configmap, new RegExp(token, "u"));
    // 自管操作（重启 / 网关自身升级）按这两个变量定位目标；缺省会回落到
    // humanthread-local-gateway，而线上实际叫 …-v2，会把错误对象当成目标。
    assert.match(configmap, /POD_NAMESPACE: "humanthread-gateway"/u);
    // 未显式指定 --gateway-service 时用默认名，必须与 05-deployment.yaml 的 metadata.name 一致。
    assert.match(configmap, /HUMANTHREAD_GATEWAY_DEPLOYMENT: "humanthread-local-gateway"/u);
    // Worker 是日志生产者：没有这条，Worker Pod 不会挂 /logs，日志中心永远为空。
    assert.match(configmap, /HUMANTHREAD_GATEWAY_WORKER_LOGS_CLAIM: "humanthread-gateway-logs-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"/u);
    assert.match(configmap, /HUMANTHREAD_GATEWAY_LOGS_SPOOL_DIR: \/data\/logs-spool/u);

    const deployment = await readFile(join(fixture.outputDir, "05-deployment.yaml"), "utf8");
    assert.match(deployment, /readOnlyRootFilesystem: true/u);
    assert.match(deployment, /runAsNonRoot: true/u);
    assert.match(deployment, /capabilities: \{ drop: \["ALL"\] \}/u);
    // 自管目标不能靠代码里的默认值：默认名是 humanthread-local-gateway，
    // 而实际部署名由 --gateway-service 决定，写进 ConfigMap 才能对上。
    assert.match(deployment, /configMapRef: \{ name: humanthread-gateway-settings \}/u);
    assert.doesNotMatch(deployment, /secretKeyRef/u);
    assert.doesNotMatch(deployment, /HUMANTHREAD_GATEWAY_BINDING_TOKEN_REF/u);
    assert.match(deployment, /name: binding-token-directory[\s\S]*readOnly: true/u);
    assert.doesNotMatch(deployment, new RegExp(token, "u"));
    assert.match(deployment, /claimName: humanthread-worker-data-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/u);
    assert.match(deployment, /mountPath: \/data/u);

    const ingress = await readFile(join(fixture.outputDir, "07-ingress.yaml"), "utf8");
    assert.match(ingress, /ingressClassName: lucky37/u);
    assert.match(ingress, /host: gateway-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\.lucky37\.cn/u);

    const kustomization = await readFile(join(fixture.outputDir, "kustomization.yaml"), "utf8");
    for (const file of files.filter((name) => name !== "kustomization.yaml")) {
      assert.ok(kustomization.includes(file), `kustomization must reference ${file}`);
    }

    const rbac = await readFile(join(fixture.outputDir, "01-rbac.yaml"), "utf8");
    assert.match(rbac, /kind: ServiceAccount/u);
    assert.match(rbac, /kind: Role/u);
    assert.doesNotMatch(rbac, /kind: ClusterRole/u);

    const snapshot = new Map();
    for (const file of files) {
      snapshot.set(file, await readFile(join(fixture.outputDir, file), "utf8"));
    }
    const rerun = await runInstaller(root, fixture.bin, validArguments(root, token), { stdin: token });
    assert.equal(rerun.code, 0, rerun.stderr);
    assert.deepEqual((await readdir(fixture.outputDir)).sort(), files);
    for (const [file, content] of snapshot) {
      assert.equal(await readFile(join(fixture.outputDir, file), "utf8"), content, `${file} must be idempotent across reruns`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects argv token delivery and empty stdin tokens before rendering", async () => {
  const root = await mkdtemp(join(tmpdir(), "humanthread-k8s-generate-token-negative-"));
  try {
    const fixture = await installFixture(root);
    const token = `htgw_${"q".repeat(43)}`;

    {
      const result = await runInstaller(root, fixture.bin, [
        ...validArguments(root, token),
        "--binding-token-ref", token,
      ], { stdin: token });
      assert.equal(result.code, 2);
      assert.match(result.stderr, /binding_token_ref_not_supported/u);
      assert.doesNotMatch(result.stderr, new RegExp(token, "u"));
      assert.equal(await pathExists(fixture.outputDir), false);
    }
    {
      const result = await runInstaller(root, fixture.bin, validArguments(root, token), { stdin: "" });
      assert.equal(result.code, 2);
      assert.equal(result.stderr, "binding_token_missing\n");
      assert.equal(await pathExists(fixture.outputDir), false);
    }
    {
      const result = await runInstaller(root, fixture.bin, [
        ...validArguments(root, token),
        "--company-ref", token,
      ], { stdin: token });
      assert.equal(result.code, 2);
      assert.equal(result.stderr, "binding_token_in_arguments\n");
      assert.doesNotMatch(result.stdout, new RegExp(token, "u"));
      assert.equal(await pathExists(fixture.outputDir), false);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("verifies an existing ConfigMap and Secret read-only when requested", async () => {
  const root = await mkdtemp(join(tmpdir(), "humanthread-k8s-verify-cluster-"));
  try {
    const token = `htgw_${"v".repeat(43)}`;
    const fixture = await installFixture(root, { installedToken: token });
    const result = await runInstaller(
      root,
      fixture.bin,
      [...validArguments(root, token), "--verify-cluster"],
      { stdin: token },
    );
    assert.equal(result.code, 0, result.stderr);
    const invocations = await readFile(join(fixture.markers, "kubectl.log"), "utf8");
    assert.doesNotMatch(invocations, /apply|create|delete|rollout/u);
    assert.match(invocations, /get configmap humanthread-gateway-settings/u);
    assert.match(invocations, /get secret humanthread-gateway-binding-/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fails closed when the existing ConfigMap or Secret readback does not match", async () => {
  const root = await mkdtemp(join(tmpdir(), "humanthread-k8s-verify-mismatch-"));
  try {
    const token = `htgw_${"m".repeat(43)}`;

    {
      const fixture = await installFixture(root, { installedHaGroup: "c".repeat(32) });
      const result = await runInstaller(
        root,
        fixture.bin,
        [...validArguments(root, token), "--verify-cluster"],
        { stdin: token },
      );
      assert.equal(result.code, 3);
      assert.match(result.stderr, /gateway_configmap_readback_failed/u);
    }
    {
      const fixture = await installFixture(root, { installedToken: `htgw_${"z".repeat(43)}` });
      const result = await runInstaller(
        root,
        fixture.bin,
        [...validArguments(root, token), "--verify-cluster"],
        { stdin: token },
      );
      assert.equal(result.code, 3);
      assert.match(result.stderr, /gateway_secret_readback_failed/u);
    }
    {
      const fixture = await installFixture(root, { kubectlReadFails: true });
      const result = await runInstaller(
        root,
        fixture.bin,
        [...validArguments(root, token), "--verify-cluster"],
        { stdin: token },
      );
      assert.equal(result.code, 3);
      assert.match(result.stderr, /gateway_configmap_readback_failed/u);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function installFixture(root, options = {}) {
  const bin = join(root, "bin");
  const markers = join(root, "markers");
  const outputDir = join(root, "rendered");
  await mkdir(bin, { recursive: true });
  await mkdir(markers, { recursive: true });
  const token = `htgw_${"t".repeat(43)}`;
  const installedToken = options.installedToken ?? token;
  const kubectl = join(bin, "kubectl");
  const lines = [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> '${markers}/kubectl.log'`,
    'case "$*" in',
    `  "get configmap humanthread-gateway-settings"*HA_GROUP_REF*) ${options.kubectlReadFails ? "exit 1" : `printf '%s' '${options.installedHaGroup ?? "a".repeat(32)}'`} ;;`,
    `  "get configmap humanthread-gateway-settings"*INSTALLATION_ID*) ${options.kubectlReadFails ? "exit 1" : "printf '%s' 'installation-fixture'"} ;;`,
    `  "get configmap humanthread-gateway-settings"*PUBLIC_ENDPOINT*) ${options.kubectlReadFails ? "exit 1" : "printf '%s' 'https://internal.example.com'"} ;;`,
    `  "get secret humanthread-gateway-binding-"*) ${options.kubectlReadFails ? "exit 1" : `printf '%s' '${Buffer.from(installedToken).toString("base64")}'`} ;;`,
    `  "get storageclass"*) printf '%s' '${options.defaultStorageClass ?? ""}' ;;`,
    "  *) exit 1 ;;",
    "esac",
  ];
  await writeFile(kubectl, `${lines.join("\n")}\n`, "utf8");
  await chmod(kubectl, 0o755);
  return { bin, markers, outputDir, token };
}

function validArguments(root, _token) {
  return [
    "--platform-url", "https://platform.internal",
    "--company-ref", "company-fixture",
    "--ha-group-ref", "a".repeat(32),
    "--binding-token-stdin",
    "--installation-id", "installation-fixture",
    "--role", "leader",
    "--image-reference", `registry.internal/gateway@sha256:${"a".repeat(64)}`,
    "--image-digest", `sha256:${"a".repeat(64)}`,
    "--worker-image-reference", `registry.internal/worker@sha256:${"b".repeat(64)}`,
    "--worker-image-digest", `sha256:${"b".repeat(64)}`,
    "--ingress-enabled",
    "--ingress-class", "lucky37",
    "--public-host", `gateway-${"a".repeat(32)}.lucky37.cn`,
    "--output-dir", join(root, "rendered"),
  ];
}

async function runInstaller(cwd, bin, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [installerPath, ...args], {
      cwd,
      env: { ...process.env, PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: cwd },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(String(chunk)));
    child.stderr.on("data", (chunk) => stderr.push(String(chunk)));
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, stdout: stdout.join(""), stderr: stderr.join("") }));
    child.stdin.end(options.stdin ?? "");
  });
}

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

test("detects the cluster default StorageClass when requested", async () => {
  const root = await mkdtemp(join(tmpdir(), "humanthread-k8s-storage-detect-"));
  try {
    const fixture = await installFixture(root, { defaultStorageClass: "nfs1" });
    const token = fixture.token;
    const result = await runInstaller(
      root,
      fixture.bin,
      [...validArguments(root, token), "--detect-storage-class"],
      { stdin: token },
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /storage_class_default=nfs1/u);
    const pvc = await readFile(join(fixture.outputDir, "04-pvc.yaml"), "utf8");
    assert.match(pvc, /storageClassName: nfs1/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("warns instead of silently rendering a Pending PVC when no default StorageClass exists", async () => {
  const root = await mkdtemp(join(tmpdir(), "humanthread-k8s-storage-missing-"));
  try {
    const fixture = await installFixture(root);
    const token = fixture.token;
    const result = await runInstaller(
      root,
      fixture.bin,
      [...validArguments(root, token), "--detect-storage-class"],
      { stdin: token },
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /storage_class_unresolved/u);
    const pvc = await readFile(join(fixture.outputDir, "04-pvc.yaml"), "utf8");
    assert.doesNotMatch(pvc, /storageClassName/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
