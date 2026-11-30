/** 插件发现与市场治理前端契约 v1；后端 HT100102/HT100103 接入前只用于 UI 与测试。 */
export type PluginSource = "local" | "online";
export type PluginTrust = "trusted" | "unverified" | "revoked";

export interface MarketplacePluginView {
  id: string;
  name: string;
  version: string;
  publisher: string;
  license: string;
  source: PluginSource;
  compatibility: string;
  trust: PluginTrust;
  installed: boolean;
  updateAvailable: boolean;
}

export const TRUST_LABEL: Record<PluginTrust, string> = {
  trusted: "可信",
  unverified: "未验证",
  revoked: "已撤销",
};
