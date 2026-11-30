import Link from "next/link";

export type AdminSettingsTab = "site" | "storage" | "worker-images" | "gateway-release";

const tabs: Array<{ key: AdminSettingsTab; label: string }> = [
  { key: "site", label: "站点域名" },
  { key: "storage", label: "文件存储" },
  { key: "worker-images", label: "Worker 镜像目录" },
  { key: "gateway-release", label: "网关安装镜像" },
];

export function AdminSettingsTabs({ activeTab }: { activeTab: AdminSettingsTab }) {
  return <nav aria-label="平台设置" className="dashboard-settings-tabs">
    {tabs.map((tab) => <Link
      key={tab.key}
      href={`/settings/admin?tab=${tab.key}`}
      aria-current={activeTab === tab.key ? "page" : undefined}
      className={activeTab === tab.key ? "is-active" : undefined}
    >{tab.label}</Link>)}
  </nav>;
}
