import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

/**
 * 部署清单契约：网关控制台的「重启网关」「升级网关」都通过 `kubectl` 操作自己的
 * Deployment，依赖 `POD_NAMESPACE` 与 `HUMANTHREAD_GATEWAY_DEPLOYMENT` 两个环境变量。
 *
 * 背景：清单原本两个变量都没声明，代码里回落到默认部署名
 * `humanthread-local-gateway`。实测测试环境实际部署名是
 * `humanthread-local-gateway-v2`（旧副本已缩到 0），于是运维点击「重启网关」
 * 会静默操作到已退役的副本。这里用清单断言把默认值钉死，避免再次漂移。
 */

const K8S_DIR = new URL("../../../../deploy/local-gateway/k8s/", import.meta.url);

function manifest(name: string): string {
  return readFileSync(new URL(name, K8S_DIR), "utf8");
}

function deploymentNames(yaml: string): string[] {
  const names: string[] = [];
  const lines = yaml.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]?.trim() !== "kind: Deployment") continue;
    for (let cursor = index + 1; cursor < Math.min(index + 8, lines.length); cursor += 1) {
      const match = /^\s{2}name:\s*(\S+)\s*$/u.exec(lines[cursor] ?? "");
      if (match) {
        names.push(match[1]!);
        break;
      }
    }
  }
  return names;
}

describe("gateway deployment manifests declare self-management identity", () => {
  it.each(["gateway.yaml", "ha.yaml"])("%s declares POD_NAMESPACE for self-management", (file) => {
    const yaml = manifest(file);
    expect(yaml).toContain("POD_NAMESPACE");
    expect(yaml).toContain("fieldRef:");
    expect(yaml).toContain("metadata.namespace");
  });

  it.each(["gateway.yaml", "ha.yaml"])("%s pins HUMANTHREAD_GATEWAY_DEPLOYMENT to a real Deployment", (file) => {
    const yaml = manifest(file);
    const names = deploymentNames(yaml);
    expect(names.length).toBeGreaterThan(0);
    const declared = [...yaml.matchAll(/HUMANTHREAD_GATEWAY_DEPLOYMENT\s*\n(?:\s+value:\s*"?([^"\n]+)"?)/gu)]
      .map((match) => match[1]!.trim());
    expect(declared.length).toBe(names.length);
    for (const value of declared) {
      expect(names).toContain(value);
    }
  });

  it("never falls back to a deployment name that the manifest does not define", () => {
    const yaml = manifest("gateway.yaml");
    const names = deploymentNames(yaml);
    const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    const fallback = /HUMANTHREAD_GATEWAY_DEPLOYMENT\)\?\.trim\(\) \|\| "([^"]+)"/u.exec(source)
      ?? /HUMANTHREAD_GATEWAY_DEPLOYMENT"\s*\?\?\s*"([^"]+)"/u.exec(source);
    if (fallback) {
      // 允许回落到清单里真实存在的部署名；否则就是会打错目标的静默默认值。
      expect(names).toContain(fallback[1]);
    }
  });

  it.each(["gateway.yaml", "ha.yaml"])("%s lets Workers write the shared /logs volume", (file) => {
    const yaml = manifest(file);
    // Worker 是日志生产者：没有这条配置，Worker Pod 就不会挂 /logs，日志中心永远为空。
    expect(yaml).toContain("HUMANTHREAD_GATEWAY_WORKER_LOGS_CLAIM");
    expect(yaml).toContain("HUMANTHREAD_GATEWAY_LOGS_SPOOL_DIR");
    // 两种写法都要认：ConfigMap 用 `key: value`，Deployment env 用 `- name: … / value:`。
    const claims = [...yaml.matchAll(/HUMANTHREAD_GATEWAY_WORKER_LOGS_CLAIM(?::\s*(\S+)|\s*\n\s+value:\s*(\S+))/gu)]
      .map((match) => (match[1] ?? match[2])!.trim())
      .filter(Boolean);
    expect(claims.length).toBeGreaterThan(0);
    for (const claim of claims) {
      // 引用的 PVC 必须在同一份清单里真实定义，不能指向不存在的卷。
      expect(yaml).toContain(`name: ${claim}`);
    }
  });
});
