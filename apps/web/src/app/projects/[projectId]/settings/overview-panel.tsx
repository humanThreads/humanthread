import Link from "next/link";
import type { ReactNode } from "react";

export interface ProjectConfigStep {
  title: string;
  note: string;
  href: string;
  done: boolean;
}

/**
 * The reviewed project settings overview opens with a four-step readiness list
 * instead of a prose paragraph, so the first screen answers "what is left".
 */
export function ProjectConfigProgress({ steps }: { steps: readonly ProjectConfigStep[] }) {
  const completed = steps.filter((step) => step.done).length;
  return (
    <section className="dashboard-detail-section">
      <header>
        <strong>项目配置进度</strong>
        <small>{completed} / {steps.length} 项已完成</small>
      </header>
      <ol className="dashboard-config-progress">
        {steps.map((step, index) => (
          <li key={step.title} className={step.done ? "is-done" : undefined}>
            <span className="dashboard-config-progress__index">{step.done ? "✓" : index + 1}</span>
            <span>
              <strong>{step.title}</strong>
              <small>{step.note}</small>
            </span>
            <Link className="dashboard-secondary-button" href={step.href}>{step.done ? "查看" : "去配置"}</Link>
          </li>
        ))}
      </ol>
    </section>
  );
}

export function ProjectSettingsSection({
  title,
  description,
  action,
  children,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="dashboard-detail-section">
      <header>
        <strong>{title}</strong>
        {description ? <small>{description}</small> : null}
        {action}
      </header>
      {children}
    </section>
  );
}
