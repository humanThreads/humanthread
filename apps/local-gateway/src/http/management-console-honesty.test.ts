import { describe, expect, it } from "vitest";

import { renderManagementConsole, type ManagementConsoleInput } from "./management-console";

/**
 * 控制台“诚实性”用例：页面文案必须与运行时实际能力一致。
 *
 * 背景：2026-11-30 排查发现三处页面仍在宣称能力缺失，而这些能力在代码里已经接通，
 * 会让管理员误判为“还没做”从而重复排期或放弃使用。反向断言（不得出现旧话术）
 * 与正向断言（必须声明真实边界）成对出现，防止只改一半。
 */

const BASE: ManagementConsoleInput = {
  page: "overview",
  authenticated: true,
  companyRef: "company-fixture",
  haGroupRef: "a".repeat(32),
  role: "leader",
  publicEndpoint: "https://gateway.example.cn",
};

function render(page: ManagementConsoleInput["page"], overrides: Partial<ManagementConsoleInput> = {}): string {
  return renderManagementConsole({ ...BASE, page, ...overrides });
}

const SETTINGS: NonNullable<ManagementConsoleInput["settings"]> = {
  version: 4,
  updatedAt: "2026-11-03T08:00:00.000Z",
  restartRequired: false,
  source: "persisted",
  runtimeSource: "persisted",
  workerRuntime: {
    kind: "kubernetes",
    image: `registry.internal/worker@sha256:${"a".repeat(64)}`,
    dataRoot: "/data",
    namespace: "humanthread-gateway",
    dataClaim: "worker-data",
    imagePullSecret: null,
    gatewayEndpoint: "http://humanthread-local-gateway:43180",
  },
  workerImageVersion: {
    versionId: "1".repeat(32),
    sourceId: "2".repeat(32),
    sourceName: "标准 Worker",
    versionTag: "20261103-a",
    repository: "registry.internal/worker",
    digest: `sha256:${"a".repeat(64)}`,
    imageReference: `registry.internal/worker@sha256:${"a".repeat(64)}`,
  },
  modelAliases: [],
  concurrency: { residentSlots: 1, elasticLimit: 0 },
};

describe("management console copy matches runtime reality", () => {
  it("mounts page no longer denies that real volumes are injected", () => {
    const html = render("mounts");
    // 旧话术：与 bootstrap/runtime.ts 的 resolveStorageVolume 注入事实相反。
    expect(html).not.toContain("当前运行时不注入真实卷");
    expect(html).not.toContain("运行时注入待接入");
    expect(html).not.toContain("配置的存储源不存在");
    // 真实边界：PVC / NFS / CSI 已注入，WebDAV 与本地宿主路径仍是占位适配器。
    expect(html).toContain("已注入 Worker Pod");
    expect(html).toContain("WebDAV");
    expect(html).toContain("占位适配器");
  });

  it("packs page separates installed-and-verified from task freezing", () => {
    const html = render("packages");
    expect(html).not.toContain("签名验签与安装尚未接入");
    expect(html).not.toContain("Pack 安装与签名验签链路未接入");
    expect(html).toContain("安装与验签已接入");
    expect(html).toContain("任务冻结引用未接入");
  });

  it("versions page distinguishes gateway self-upgrade from rolling plans", () => {
    const html = render("versions", { settings: SETTINGS });
    expect(html).not.toContain("运行时升级未接入");
    expect(html).not.toContain("当前仅 Worker 基础镜像版本可用");
    expect(html).toContain("网关自身升级已可用");
    expect(html).toContain("滚动升级计划未接入");
  });

  it("keeps every page free of blanket 'not wired' claims for capabilities that exist", () => {
    for (const page of ["overview", "workers", "mounts", "logs", "packages", "versions", "storage"] as const) {
      const html = render(page, { settings: SETTINGS });
      expect(html).not.toContain("运行时注入待接入");
      expect(html).not.toContain("签名验签与安装尚未接入");
    }
  });
});
