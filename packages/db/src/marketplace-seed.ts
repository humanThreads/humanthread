import { createHash } from "node:crypto";

import { prisma } from "./prisma";

export interface MarketplacePluginSeed {
  name: string;
  version: string;
  publisher: string;
  license: string;
  compatibility: string;
  source: "local" | "online";
  trust: "trusted" | "unverified";
  /**
   * 目录类别：基础依赖 vs 业务场景插件。
   *
   * 当前 11 条全部是 Worker 运行所需的基础库，不具备任何业务场景能力；
   * 明确标注可避免用户误以为市场已覆盖行业场景。
   */
  catalogKind: "runtime_dependency" | "business_scenario";
}

/**
 * Curated baseline for the plugin market. Entries are catalog metadata only;
 * installing a package still goes through the signed package-version flow.
 */
export const MARKETPLACE_PLUGIN_SEEDS: readonly MarketplacePluginSeed[] = [
  { name: "webdev-cli", version: "0.0.8", publisher: "HumanThread", license: "MIT", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
  { name: "webdav", version: "5.11.0", publisher: "perry-mitchell", license: "MIT", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
  { name: "simple-git", version: "4.0.2", publisher: "Steve King", license: "MIT", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
  { name: "playwright-core", version: "1.65.0", publisher: "Microsoft", license: "Apache-2.0", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
  { name: "sharp", version: "0.35.5", publisher: "Lovell Fuller", license: "Apache-2.0", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
  { name: "@modelcontextprotocol/sdk", version: "1.32.2", publisher: "Model Context Protocol", license: "MIT", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
  { name: "yaml", version: "2.9.1", publisher: "Eemeli Aro", license: "ISC", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
  { name: "fast-glob", version: "3.3.3", publisher: "Denis Malinochkin", license: "MIT", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
  { name: "dockerode", version: "5.0.1", publisher: "Dockerode", license: "Apache-2.0", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
  { name: "@openai/codex", version: "0.167.1", publisher: "OpenAI", license: "Apache-2.0", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
  { name: "@deepseek-ai/dsh", version: "0.2.2-rc.1", publisher: "DeepSeek", license: "MIT", compatibility: ">=0.1.7", source: "online", trust: "trusted", catalogKind: "runtime_dependency" },
];

export function marketplacePluginSeedId(name: string, version: string): string {
  return createHash("md5").update(`marketplace-plugin\0${name}\0${version}`).digest("hex");
}

interface MarketplaceSeedDb {
  marketplacePlugin: {
    upsert(args: unknown): Promise<unknown>;
  };
}

export async function seedMarketplacePlugins(dependencies: { db?: MarketplaceSeedDb } = {}): Promise<number> {
  const db = (dependencies.db ?? prisma) as unknown as MarketplaceSeedDb;
  for (const plugin of MARKETPLACE_PLUGIN_SEEDS) {
    await db.marketplacePlugin.upsert({
      where: { name_version: { name: plugin.name, version: plugin.version } },
      update: {
        publisher: plugin.publisher,
        license: plugin.license,
        compatibility: plugin.compatibility,
        source: plugin.source,
        trust: plugin.trust,
        catalogKind: plugin.catalogKind,
        revokedAt: null,
      },
      create: {
        id: marketplacePluginSeedId(plugin.name, plugin.version),
        ...plugin,
      },
    });
  }
  return MARKETPLACE_PLUGIN_SEEDS.length;
}
