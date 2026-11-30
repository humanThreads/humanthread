import Link from "next/link";
import type { ComponentPropsWithoutRef, ReactNode } from "react";

export type WorkbenchButtonVariant = "primary" | "secondary" | "danger" | "ghost";
export type WorkbenchButtonSize = "normal" | "small";

const BUTTON_BASE =
  "dashboard-button inline-flex items-center justify-center gap-2 font-semibold transition";

const BUTTON_VARIANTS: Record<WorkbenchButtonVariant, string> = {
  primary: "dashboard-primary-button",
  secondary: "dashboard-secondary-button",
  danger: "dashboard-secondary-button dashboard-secondary-button--danger",
  ghost: "dashboard-secondary-button dashboard-secondary-button--ghost",
};

const BUTTON_SIZES: Record<WorkbenchButtonSize, string> = {
  normal: "min-h-8 px-3 py-1.5 text-sm",
  small: "min-h-7 px-2.5 py-1 text-xs",
};

export function getWorkbenchButtonClassName(
  input: {
    variant?: WorkbenchButtonVariant;
    size?: WorkbenchButtonSize;
    className?: string | undefined;
  } = {},
) {
  return [
    BUTTON_BASE,
    BUTTON_VARIANTS[input.variant ?? "secondary"],
    BUTTON_SIZES[input.size ?? "normal"],
    input.className,
  ]
    .filter(Boolean)
    .join(" ");
}

export function WorkbenchButton({
  href,
  target,
  rel,
  variant = "secondary",
  size = "normal",
  className,
  children,
  ...props
}: {
  href?: string;
  /** Only meaningful with `href`: opens the linked view in a separate tab. */
  target?: string;
  rel?: string;
  variant?: WorkbenchButtonVariant;
  size?: WorkbenchButtonSize;
  className?: string | undefined;
  children?: ReactNode;
} & ComponentPropsWithoutRef<"button">) {
  const classes = getWorkbenchButtonClassName({ variant, size, className });

  if (href) {
    return (
      <Link href={href} className={classes} {...(target ? { target } : {})} {...(rel ? { rel } : {})}>
        {children}
      </Link>
    );
  }

  return (
    <button {...props} className={classes}>
      {children}
    </button>
  );
}

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle: string;
  actions?: ReactNode;
}) {
  return (
    <header className="mb-5 mt-4 flex flex-wrap items-start justify-between gap-4 border-b border-[#dde4ee] px-4 pb-4 sm:px-6 lg:px-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-[-0.02em] text-[#17233a]">
          {title}
        </h1>
        <p className="mt-1 max-w-3xl text-sm leading-6 text-[#5d6b83]">
          {subtitle}
        </p>
      </div>
      {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
    </header>
  );
}

export function Panel({
  title,
  action,
  caption,
  children,
  className,
}: {
  title: string;
  action?: ReactNode;
  caption?: string;
  children?: ReactNode;
  className?: string | undefined;
}) {
  // Reviewed workbench panel: header (title + optional caption + action) and body.
  return (
    <section className={["dashboard-view-panel", className].filter(Boolean).join(" ")}>
      <header>
        <div>
          <h2>{title}</h2>
          {caption ? <small>{caption}</small> : null}
        </div>
        {action}
      </header>
      {children}
    </section>
  );
}

export function KpiCard({
  label,
  value,
  caption,
}: {
  label: string;
  value: string | number;
  caption: string;
}) {
  return (
    <article className="dashboard-stat">
      <span>{label}</span>
      <strong>{value}</strong>
      <small>{caption}</small>
    </article>
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="dashboard-empty">
      <strong>{title}</strong>
      <small>{description}</small>
      {action}
    </div>
  );
}

export function Callout({
  title,
  children,
}: {
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="rounded-xl border border-[#b6d7f2] bg-[#ddf4ff] p-4 text-sm leading-6 text-[#0a3069]">
      <div className="font-semibold">{title}</div>
      <div className="mt-1">{children}</div>
    </div>
  );
}

export function StatusPill({
  tone = "default",
  children,
}: {
  tone?: "default" | "success" | "danger" | "warning" | "blue";
  children?: ReactNode;
}) {
  const tones = {
    default: "dashboard-status--neutral",
    success: "dashboard-status--positive",
    danger: "dashboard-status--red",
    warning: "dashboard-status--amber",
    blue: "dashboard-status--blue",
  };

  return (
    <span
      className={`dashboard-status ${tones[tone]}`}
    >
      {children}
    </span>
  );
}

export function SegmentedControl({
  items,
  activeKey,
}: {
  items: Array<{
    key: string;
    label: string;
    href: string;
  }>;
  activeKey: string;
}) {
  return (
    <div className="inline-flex overflow-hidden rounded-[8px] border border-[#ccd5e1] bg-white/60">
      {items.map((item) => (
        <Link
          key={item.key}
          href={item.href}
          className={
            item.key === activeKey
              ? "border-r border-[#ccd5e1] bg-[#0969da] px-3 py-1.5 text-xs font-semibold text-white last:border-r-0"
              : "border-r border-[#ccd5e1] px-3 py-1.5 text-xs font-semibold text-[#17233a] hover:bg-[#f2f5fa] last:border-r-0"
          }
        >
          {item.label}
        </Link>
      ))}
    </div>
  );
}
