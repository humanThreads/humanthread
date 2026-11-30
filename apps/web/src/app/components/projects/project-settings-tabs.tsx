import Link from "next/link";
import type { ReactNode } from "react";

export type ProjectSettingsTab = "overview" | "gateway" | "environment";

/** Short code lives inside the overview; the Loop workflow is configured from
 *  the team designer, and onboarding was folded into environment + gateway. */
const tabs: Array<{ key: ProjectSettingsTab; label: string }> = [
  { key: "overview", label: "项目概览" },
  { key: "gateway", label: "执行网关" },
  { key: "environment", label: "环境与凭证" },
];

export function ProjectSettingsTabs({ projectId, activeTab, canEdit, children }: { projectId: string; activeTab: ProjectSettingsTab; canEdit: boolean; children: ReactNode }) {
  return <div className="dashboard-project-settings">
    <nav aria-label="项目设置" className="dashboard-detail-tabs">
      {tabs.filter((tab) => canEdit || tab.key === "overview").map((tab) => <Link key={tab.key} href={`/projects/${encodeURIComponent(projectId)}/settings?tab=${tab.key}`} aria-current={activeTab === tab.key ? "page" : undefined} className={activeTab === tab.key ? "is-active" : undefined}>{tab.label}</Link>)}
    </nav>
    <div className="dashboard-detail-panel">{children}</div>
  </div>;
}
