import { createHash } from "node:crypto";

import { prisma } from "./prisma";

export interface MarketplacePluginDto {
  id: string;
  name: string;
  version: string;
  publisher: string;
  license: string;
  source: "local" | "online";
  compatibility: string;
  trust: "trusted" | "unverified" | "revoked";
  /** 目录类别：区分 Worker 基础依赖与业务场景插件。 */
  catalogKind: "runtime_dependency" | "business_scenario";
  installed: boolean;
  updateAvailable: boolean;
}

interface MarketDb {
  marketplacePlugin: { findMany(args: unknown): Promise<Array<Record<string, any>>> };
  companyPluginInstallation?: { findMany(args: unknown): Promise<Array<Record<string, any>>> };
}

export async function listMarketplacePlugins(input: { companyId: string; db?: MarketDb }): Promise<MarketplacePluginDto[]> {
  const db = (input.db ?? prisma) as unknown as MarketDb;
  const [rows, installs] = await Promise.all([
    db.marketplacePlugin.findMany({ orderBy: [{ name: "asc" }, { createdAt: "desc" }] }),
    db.companyPluginInstallation?.findMany({ where: { companyId: input.companyId }, select: { packageId: true } }) ?? Promise.resolve([]),
  ]);
  const installed = new Set(installs.map((row) => String(row.packageId ?? "")));
  return rows.map((row) => ({
    id: String(row.id),
    name: String(row.name),
    version: String(row.version),
    publisher: String(row.publisher),
    license: String(row.license || "未声明"),
    source: row.source === "local" ? "local" : "online",
    compatibility: String(row.compatibility ?? "未声明"),
    trust: row.revokedAt ? "revoked" : row.trust === "trusted" ? "trusted" : "unverified",
    catalogKind: row.catalogKind === "business_scenario" ? "business_scenario" : "runtime_dependency",
    installed: installed.has(String(row.name)) || installed.has(String(row.id)),
    updateAvailable: false,
  }));
}

export async function revokeMarketplacePlugin(input: {
  pluginId: string;
  actorUserId: string;
  reason: string;
  db?: {
    marketplacePlugin: { updateMany(args: unknown): Promise<{ count: number }> };
    marketplaceAudit: { create(args: unknown): Promise<unknown> };
  };
}): Promise<void> {
  if (!input.reason.trim()) throw Object.assign(new Error("下架原因必填"), { code: "marketplace_reason_required" });
  const digest = createHash("md5").update(`marketplace-actor\0${input.actorUserId}`).digest("hex");
  const id = createHash("md5").update(`audit\0${input.pluginId}\0${Date.now()}`).digest("hex");
  const db = (input.db ?? prisma) as unknown as { marketplacePlugin: { updateMany(args: unknown): Promise<{ count: number }> }; marketplaceAudit: { create(args: unknown): Promise<unknown> } };
  const result = await db.marketplacePlugin.updateMany({ where: { id: input.pluginId }, data: { revokedAt: new Date() } });
  if (result.count === 0) throw Object.assign(new Error("插件不存在"), { code: "marketplace_plugin_not_found" });
  await db.marketplaceAudit.create({ data: { id, pluginId: input.pluginId, action: "revoke", reason: input.reason.slice(0, 512), actorDigest: digest } });
}

export async function listMarketplaceAudit(input: {
  pluginId?: string;
  limit?: number;
  db?: { marketplaceAudit: { findMany(args: unknown): Promise<Array<Record<string, any>>> } };
}): Promise<Array<{ id: string; pluginId: string; action: string; reason: string; actorDigest: string; createdAt: string }>> {
  const db = (input.db ?? prisma) as unknown as { marketplaceAudit: { findMany(args: unknown): Promise<Array<Record<string, any>>> } };
  const rows = await db.marketplaceAudit.findMany({
    where: input.pluginId ? { pluginId: input.pluginId } : {},
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    take: Math.min(200, Math.max(1, input.limit ?? 50)),
  });
  return rows.map((row) => ({
    id: String(row.id), pluginId: String(row.pluginId), action: String(row.action),
    reason: String(row.reason), actorDigest: String(row.actorDigest),
    createdAt: new Date(row.createdAt).toISOString(),
  }));
}
