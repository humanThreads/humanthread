import { describe, expect, it } from "vitest";

import { listMarketplacePlugins, revokeMarketplacePlugin } from "./marketplace";

describe("listMarketplacePlugins", () => {
  it("marks revoked and unverified sources without inventing installs", async () => {
    const result = await listMarketplacePlugins({ companyId: "c1", db: {
      marketplacePlugin: { findMany: async () => [
        { id: "a", name: "p1", version: "1", publisher: "v", license: "MIT", source: "online", trust: "trusted", compatibility: "M4", revokedAt: new Date() },
        { id: "b", name: "p2", version: "2", publisher: "v", license: "", source: "other", trust: "unknown", compatibility: "" },
      ] },
      companyPluginInstallation: { findMany: async () => [{ packageId: "p2" }] },
    } });
    expect(result[0]).toMatchObject({ trust: "revoked", installed: false });
    expect(result[1]).toMatchObject({ source: "online", trust: "unverified", license: "未声明", installed: true });
  });
});

describe("marketplace governance", () => {
  it("requires a reason and audits revoke without actor identity", async () => {
    const audits: any[] = [];
    const db = {
      marketplacePlugin: { updateMany: async () => ({ count: 1 }) },
      marketplaceAudit: { create: async ({ data }: any) => { audits.push(data); return data; } },
    };
    await expect(revokeMarketplacePlugin({ pluginId: "a", actorUserId: "u", reason: "", db })).rejects.toMatchObject({ code: "marketplace_reason_required" });
    await revokeMarketplacePlugin({ pluginId: "a", actorUserId: "u", reason: "恶意插件", db });
    expect(audits[0].actorDigest).toHaveLength(32);
    expect(JSON.stringify(audits[0])).not.toContain("actorUserId");
    expect(audits[0].actorDigest).not.toBe("u");
  });
});
