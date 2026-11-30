import Link from "next/link";
import { Bot, BookOpen, FileText, History, Users } from "lucide-react";
import type { ProjectHubView } from "../../../lib/workbench/workbench-projects";

export function ProjectResourcePanel({ projectId, resources }: { projectId: string; resources: ProjectHubView["resources"] }) {
  const items = [
    { href: `/documents?project=${encodeURIComponent(projectId)}`, label: "项目文档", value: `${resources.documents} 个`, icon: FileText },
    { href: `/projects/${encodeURIComponent(projectId)}/members`, label: "项目成员", value: `${resources.members} 人`, icon: Users },
    { href: `/projects/${encodeURIComponent(projectId)}/smart-teams`, label: "智能团队", value: "团队、模板、派发与验收", icon: Bot },
    { href: `/projects/${encodeURIComponent(projectId)}/knowledge`, label: "项目知识库", value: "查询与审核", icon: BookOpen },
    { href: `/projects/${encodeURIComponent(projectId)}/activity`, label: "决策与活动", value: `${resources.activities} 条`, icon: History },
    { href: `/agents?project=${encodeURIComponent(projectId)}`, label: "自动化摘要", value: resources.automationState, icon: Bot },
  ];
  return (
    <section className="dashboard-detail-section dashboard-detail-section--inline">
      <strong>项目资源</strong>
      <div className="dashboard-resource-strip">
        {items.map((item) => (
          <Link key={item.href} href={item.href} className="dashboard-resource-strip__item">
            <item.icon aria-hidden="true" className="size-4" />
            <span>{item.label}</span>
            <em>{item.value}</em>
          </Link>
        ))}
      </div>
    </section>
  );
}
