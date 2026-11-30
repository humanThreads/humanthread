import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { buildGatewayInstallCommand, buildLinuxGatewayInstallCommand } from "./install-command";

const DIGEST = `sha256:${"a".repeat(64)}`;
const IMAGE = `registry.internal/humanthread/local-gateway@${DIGEST}`;
const WORKER_DIGEST = `sha256:${"c".repeat(64)}`;
const WORKER_IMAGE = `registry.internal/humanthread/linux-worker@${WORKER_DIGEST}`;
const BINDING_TOKEN = "htgw_fixture-one-time-binding-reference";

function baseInput() {
  return {
    platformUrl: "https://www.humanthread.cn",
    companyId: "company_1",
    groupId: "b".repeat(32),
    bindingToken: BINDING_TOKEN,
    installationId: "gateway-installation-a",
    role: "leader" as const,
    imageReference: IMAGE,
    imageDigest: DIGEST,
    workerImageReference: WORKER_IMAGE,
    workerImageDigest: WORKER_DIGEST,
  };
}

function expectStdinDelivery(command: string, installerPath: string): void {
  expect(command).toContain("printf '请粘贴一次性绑定码: '; read -rs HT_BINDING_TOKEN");
  expect(command).toContain('ht_installer="$(mktemp)"');
  expect(command).toContain('chmod 600 "$ht_installer"');
  expect(command).toContain(`curl -fsSL 'https://www.humanthread.cn${installerPath}' -o "$ht_installer"`);
  expect(command).toContain('printf \'%s\\n\' "$HT_BINDING_TOKEN" | bash "$ht_installer" --binding-token-stdin');
  expect(command).toContain("ht_status=$?");
  expect(command).toContain('rm -f "$ht_installer"');
  expect(command).toContain('test "$ht_status" -eq 0');
}

describe("buildGatewayInstallCommand", () => {
  it("delivers the one-time token through stdin instead of the shell argument list", () => {
    const command = buildLinuxGatewayInstallCommand(baseInput());

    expectStdinDelivery(command, "/api/local-gateway/install/linux");
    expect(command).toContain("https://www.humanthread.cn/api/local-gateway/install/linux");
    expect(command).toContain("--platform-url 'https://www.humanthread.cn'");
    expect(command).toContain("--company-ref 'company_1'");
    expect(command).toContain(`--ha-group-ref '${"b".repeat(32)}'`);
    expect(command).toContain("--installation-id 'gateway-installation-a'");
    expect(command).toContain("--role 'leader'");
    expect(command).toContain(`--image-reference '${IMAGE}'`);
    expect(command).toContain(`--image-digest '${DIGEST}'`);
    expect(command).toContain(`--worker-image-reference '${WORKER_IMAGE}'`);
    expect(command).toContain(`--worker-image-digest '${WORKER_DIGEST}'`);
  });

  it("never embeds the binding token in the command or its argv", () => {
    for (const deploymentMethod of ["linux", "kubernetes"] as const) {
      const command = buildGatewayInstallCommand(baseInput(), deploymentMethod);
      expect(command).not.toContain(BINDING_TOKEN);
      expect(command).not.toContain("htgw_");
      expect(command).not.toContain("--binding-token-ref");
      expect(command).toContain("--binding-token-stdin");
    }
  });

  it("keeps a token-shaped value out of the command even when it contains shell metacharacters", () => {
    const hostileToken = "fixture'; touch /tmp/gateway-escaped; #";

    const command = buildLinuxGatewayInstallCommand({ ...baseInput(), bindingToken: hostileToken });

    expect(command).not.toContain("touch /tmp/gateway-escaped");
    expect(command).not.toContain(hostileToken);
    expect(command).toContain("printf '请粘贴一次性绑定码: '; read -rs HT_BINDING_TOKEN");
  });

  it("can issue a Kubernetes installer command with stdin token delivery", () => {
    const command = buildGatewayInstallCommand({
      ...baseInput(),
      platformUrl: "https://www.humanthread.cn/ht-stage/",
    }, "kubernetes");

    expect(command).toContain("https://www.humanthread.cn/ht-stage/api/local-gateway/install/kubernetes");
    expect(command).not.toContain("/install/linux");
    expectStdinDelivery(command, "/ht-stage/api/local-gateway/install/kubernetes");
    expect(command).toContain("--worker-image-reference 'registry.internal/humanthread/linux-worker@sha256:");
  });

  it("includes the reviewed Kubernetes image pull and storage settings", () => {
    const command = buildGatewayInstallCommand({
      ...baseInput(),
      imagePullSecret: "harbor-registry",
      storageClass: "nfs1",
      storageSize: "20Gi",
      workerDataClaim: "humanthread-worker-data",
      ingressEnabled: true,
      ingressClass: "lucky37",
      publicHost: `gateway-${"a".repeat(32)}.lucky37.cn`,
    }, "kubernetes");

    expect(command).toContain("--image-pull-secret 'harbor-registry'");
    expect(command).toContain("--storage-class 'nfs1'");
    expect(command).toContain("--storage-size '20Gi'");
    expect(command).not.toContain("--worker-data-claim");
    expect(command).not.toContain("--detect-storage-class");
    expect(command).toContain("--ingress-class 'lucky37'");
    expect(command).toContain(`--public-host 'gateway-${"a".repeat(32)}.lucky37.cn'`);
  });

  it("asks the installer to detect the cluster default StorageClass when none is chosen", () => {
    const command = buildGatewayInstallCommand(baseInput(), "kubernetes");
    expect(command).toContain("--detect-storage-class");
    expect(command).not.toContain("--storage-class");
  });

  it("passes a custom Kubernetes namespace and keeps it out of Linux installs", () => {
    const kubernetes = buildGatewayInstallCommand({
      ...baseInput(),
      kubernetesNamespace: "humanthread-etl",
    }, "kubernetes");
    expect(kubernetes).toContain("--namespace 'humanthread-etl'");

    const linux = buildLinuxGatewayInstallCommand({
      ...baseInput(),
      kubernetesNamespace: "humanthread-etl",
    });
    expect(linux).not.toContain("--namespace");

    for (const kubernetesNamespace of ["HumanThread", "../etl", "etl_prod", "-etl", "etl-"]) {
      expect(() => buildGatewayInstallCommand({
        ...baseInput(),
        kubernetesNamespace,
      }, "kubernetes")).toThrow(/namespace/u);
    }
  });

  it("passes an explicit Linux public endpoint without treating loopback as public", () => {
    expect(buildLinuxGatewayInstallCommand({
      ...baseInput(),
      publicEndpoint: "http://gateway.internal:43180",
    })).toContain("--public-endpoint 'http://gateway.internal:43180'");
    expect(() => buildLinuxGatewayInstallCommand({
      ...baseInput(),
      publicEndpoint: "http://127.0.0.1:43180",
    })).toThrow(/公开入口/u);
  });

  it("rejects mutable images and mismatched digests before rendering a command", () => {
    expect(() => buildLinuxGatewayInstallCommand({
      ...baseInput(),
      imageReference: "registry.internal/humanthread/local-gateway:latest",
    })).toThrow(/Digest/u);

    expect(() => buildLinuxGatewayInstallCommand({
      ...baseInput(),
      imageDigest: `sha256:${"d".repeat(64)}`,
    })).toThrow(/Digest/u);
  });

  it("rejects a gateway group reference that cannot be registered", () => {
    expect(() => buildLinuxGatewayInstallCommand({
      ...baseInput(),
      groupId: "../../invalid-group",
    })).toThrow(/网关组/u);
  });

  it("rejects a mutable Worker image before rendering a command", () => {
    expect(() => buildLinuxGatewayInstallCommand({
      ...baseInput(),
      workerImageReference: "registry.internal/humanthread/linux-worker:latest",
    })).toThrow(/Worker/u);
  });

  it("quotes values instead of interpolating them as shell code", () => {
    const command = buildLinuxGatewayInstallCommand({
      ...baseInput(),
      installationId: "gateway'; touch /tmp/gateway-escaped; #",
    });

    expect(command).toContain("'gateway'\\''; touch /tmp/gateway-escaped; #'");
    expect(command).not.toContain("--installation-id 'gateway'; touch");
  });

  it("feeds the pasted token to the installer stdin and never to its argv", () => {
    const token = `htgw_${"t".repeat(43)}`;
    const root = mkdtempSync(join(tmpdir(), "humanthread-install-command-"));
    try {
      const fakeCurl = join(root, "curl");
      writeFileSync(fakeCurl, [
        "#!/bin/sh",
        'out=""',
        'while [ "$#" -gt 0 ]; do',
        '  case "$1" in',
        '    -o) out="$2"; shift 2 ;;',
        "    *) shift ;;",
        "  esac",
        "done",
        "cat > \"$out\" <<'SH'",
        "#!/usr/bin/env bash",
        "IFS= read -r TOKEN",
        'if [ "$TOKEN" = "__TOKEN__" ]; then echo "token_ok=yes"; else echo "token_ok=no"; fi',
        'echo "argv=$*"',
        "if [ \"$*\" = \"*__TOKEN__*\" ]; then echo \"argv_leak=yes\"; else echo \"argv_leak=no\"; fi",
        "SH",
        'chmod +x "$out"',
      ].join("\n").replaceAll("__TOKEN__", token), { mode: 0o755 });
      chmodSync(fakeCurl, 0o755);

      const command = buildGatewayInstallCommand({ ...baseInput(), bindingToken: token });
      const result = spawnSync("bash", ["-c", command], {
        input: `${token}\n`,
        encoding: "utf8",
        env: { ...process.env, PATH: `${root}:${process.env.PATH ?? ""}` },
      });

      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("token_ok=yes");
      expect(result.stdout).toContain("argv=--binding-token-stdin");
      expect(result.stdout).toContain("argv_leak=no");
      expect(result.stdout).not.toContain(token);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("renders a syntactically valid command for both installers", () => {
    for (const deploymentMethod of ["linux", "kubernetes"] as const) {
      const command = buildGatewayInstallCommand(baseInput(), deploymentMethod);
      const checked = spawnSync("bash", ["-n"], { input: command, encoding: "utf8" });
      expect(checked.stderr).toBe("");
      expect(checked.status).toBe(0);
    }
  });

  it("rejects a non-HTTPS platform URL before rendering a command", () => {
    expect(() => buildLinuxGatewayInstallCommand({
      ...baseInput(),
      platformUrl: "http://www.humanthread.cn",
    })).toThrow(/HTTPS/u);
  });
});
