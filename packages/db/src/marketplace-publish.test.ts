import { describe, expect, it, vi } from "vitest";

import { buildMarketplaceEntryFromPackage } from "./marketplace-publish";

const packageVersion = {
  id: "a".repeat(32),
  companyId: "company_1",
  packageId: "io.acme.crm",
  version: "1.0.0",
  displayName: "ACME CRM",
  digest: `sha256:${"b".repeat(64)}`,
  publisherId: "acme",
  signatureStatus: "trusted",
  manifest: {
    license: { spdx: "MIT" },
    compatibleHumanThreadVersions: { min: "0.1.0" },
  },
};

describe("上架条目构造", () => {
  it("从已签名的包版本构造市场条目", () => {
    const entry = buildMarketplaceEntryFromPackage({ packageVersion, catalogKind: "business_scenario" });
    expect(entry.name).toBe("io.acme.crm");
    expect(entry.version).toBe("1.0.0");
    expect(entry.publisher).toBe("acme");
    expect(entry.license).toBe("MIT");
    expect(entry.compatibility).toBe(">=0.1.0");
    // 必须指向真实包版本，否则上架后无法追溯到可安装的产物
    expect(entry.packageVersionId).toBe(packageVersion.id);
    expect(entry.digest).toBe(packageVersion.digest);
    expect(entry.catalogKind).toBe("business_scenario");
  });

  it("签名未验证的包不允许上架", () => {
    expect(() => buildMarketplaceEntryFromPackage({
      packageVersion: { ...packageVersion, signatureStatus: "pending" },
      catalogKind: "business_scenario",
    })).toThrow(/签名|signature/u);
  });

  it("缺少 license 或兼容范围时给出明确错误", () => {
    expect(() => buildMarketplaceEntryFromPackage({
      packageVersion: { ...packageVersion, manifest: { compatibleHumanThreadVersions: { min: "0.1.0" } } },
      catalogKind: "business_scenario",
    })).toThrow(/license|许可证/u);
    expect(() => buildMarketplaceEntryFromPackage({
      packageVersion: { ...packageVersion, manifest: { license: { spdx: "MIT" } } },
      catalogKind: "business_scenario",
    })).toThrow(/兼容|compatibility/u);
  });

  it("条目 id 由包名与版本派生，可复现", () => {
    const first = buildMarketplaceEntryFromPackage({ packageVersion, catalogKind: "business_scenario" });
    const second = buildMarketplaceEntryFromPackage({ packageVersion, catalogKind: "business_scenario" });
    expect(first.id).toBe(second.id);
    expect(first.id).toMatch(/^[a-f0-9]{32}$/u);
  });
});

describe("上架服务", () => {
  function makeDb(overrides: Record<string, unknown> = {}) {
    const created: Record<string, unknown>[] = [];
    const audits: Record<string, unknown>[] = [];
    return {
      created,
      audits,
      pluginPackageVersion: { findUnique: vi.fn(async () => ({ ...packageVersion, ...overrides })) },
      marketplacePlugin: {
        upsert: vi.fn(async (args: { create: Record<string, unknown> }) => {
          created.push(args.create);
          return args.create;
        }),
      },
      marketplaceAudit: { create: vi.fn(async (args: { data: Record<string, unknown> }) => { audits.push(args.data); return {}; }) },
    };
  }

  it("上架后条目指向真实包版本与摘要", async () => {
    const { publishMarketplacePlugin } = await import("./marketplace-publish");
    const db = makeDb();
    const draft = await publishMarketplacePlugin(
      { packageVersionId: packageVersion.id, actorUserId: "user_1" },
      { db },
    );
    expect(draft.packageVersionId).toBe(packageVersion.id);
    expect(db.created[0]).toMatchObject({
      name: "io.acme.crm",
      packageVersionId: packageVersion.id,
      digest: packageVersion.digest,
    });
    // 上架必须留审计
    expect(db.audits[0]).toMatchObject({ action: "publish" });
  });

  it("签名未验证时拒绝上架", async () => {
    const { publishMarketplacePlugin } = await import("./marketplace-publish");
    const db = makeDb({ signatureStatus: "pending" });
    await expect(publishMarketplacePlugin({ packageVersionId: packageVersion.id, actorUserId: "u" }, { db }))
      .rejects.toThrow(/签名/u);
  });

  it("包版本不存在时给出明确错误", async () => {
    const { publishMarketplacePlugin } = await import("./marketplace-publish");
    const db = makeDb();
    db.pluginPackageVersion.findUnique = vi.fn(async () => null);
    await expect(publishMarketplacePlugin({ packageVersionId: "x".repeat(32), actorUserId: "u" }, { db }))
      .rejects.toMatchObject({ code: "plugin_version_not_found" });
  });
});

describe("签名状态取值必须与平台一致", () => {
  it('平台内部用 "trusted" 表示已验证，不是 "verified"', async () => {
    // 回归：曾把判断写成 !== "verified"，导致已信任的包永远无法上架。
    const { buildMarketplaceEntryFromPackage } = await import("./marketplace-publish");
    expect(() => buildMarketplaceEntryFromPackage({
      packageVersion: { ...packageVersion, signatureStatus: "trusted" },
      catalogKind: "business_scenario",
    })).not.toThrow();
    expect(() => buildMarketplaceEntryFromPackage({
      packageVersion: { ...packageVersion, signatureStatus: "verified" },
      catalogKind: "business_scenario",
    })).toThrow(/签名/u);
  });
});
