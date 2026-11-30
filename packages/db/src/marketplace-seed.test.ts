import { describe, expect, it, vi } from "vitest";

import { MARKETPLACE_PLUGIN_SEEDS, marketplacePluginSeedId, seedMarketplacePlugins } from "./marketplace-seed";

describe("seedMarketplacePlugins", () => {
  it("upserts every curated plugin idempotently", async () => {
    const upsert = vi.fn(async () => ({}));
    const count = await seedMarketplacePlugins({ db: { marketplacePlugin: { upsert } } });
    expect(count).toBe(MARKETPLACE_PLUGIN_SEEDS.length);
    expect(upsert).toHaveBeenCalledTimes(MARKETPLACE_PLUGIN_SEEDS.length);
    expect(upsert.mock.calls[0]![0]).toMatchObject({
      where: { name_version: { name: "webdev-cli", version: "0.0.8" } },
      create: { id: marketplacePluginSeedId("webdev-cli", "0.0.8"), name: "webdev-cli", trust: "trusted" },
    });
  });

  it("keeps stable ids and includes gateway-required plugins", () => {
    expect(marketplacePluginSeedId("webdev-cli", "0.0.8")).toMatch(/^[a-f0-9]{32}$/u);
    expect(MARKETPLACE_PLUGIN_SEEDS.map((plugin) => plugin.name)).toEqual(expect.arrayContaining([
      "webdev-cli", "webdav", "simple-git", "playwright-core", "sharp", "@modelcontextprotocol/sdk",
    ]));
  });
});

describe("插件市场种子必须真正落库（HT100204）", () => {
  it("目录条目被标记为基础依赖，与业务插件区分", () => {
    // 现有 11 条是 Worker 基础库（sharp/yaml/simple-git 等），
    // 不是业务场景插件；必须有字段让市场页能区分，避免误导用户。
    for (const plugin of MARKETPLACE_PLUGIN_SEEDS) {
      expect(plugin).toHaveProperty("catalogKind");
      expect(plugin.catalogKind).toBe("runtime_dependency");
    }
  });

  it("seed 幂等：重复执行不产生重复行", async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const db = {
      marketplacePlugin: {
        upsert: vi.fn(async (args: { where: { name_version: { name: string; version: string } }; create: Record<string, unknown> }) => {
          const key = `${args.where.name_version.name}@${args.where.name_version.version}`;
          if (!rows.has(key)) rows.set(key, args.create);
          return {};
        }),
      },
    };
    await seedMarketplacePlugins({ db });
    await seedMarketplacePlugins({ db });
    expect(rows.size).toBe(MARKETPLACE_PLUGIN_SEEDS.length);
  });
});
