import {
  Bell,
  BookOpen,
  Bot,
  ChartColumn,
  FolderKanban,
  House,
  Layers3,
  Puzzle,
  ListChecks,
  MessageSquareText,
  Settings,
  Users,
} from "lucide-react";
import type { WorkbenchNavItem } from "./workbench-nav";

export type WorkbenchNavIconName = WorkbenchNavItem["icon"];

const WORKBENCH_NAV_ICONS: Record<WorkbenchNavItem["icon"], typeof House> = {
  home: House,
  tasks: ListChecks,
  message: MessageSquareText,
  bell: Bell,
  folder: FolderKanban,
  users: Users,
  book: BookOpen,
  chart: ChartColumn,
  layers: Layers3,
  puzzle: Puzzle,
  settings: Settings,
};

export function WorkbenchNavIcon({
  name,
  active,
}: {
  name: WorkbenchNavItem["icon"];
  active: boolean;
}) {
  const className = active ? "h-4 w-4 text-[#0969da]" : "h-4 w-4 text-[#5d6b83]";
  const Icon = WORKBENCH_NAV_ICONS[name];
  return <Icon aria-hidden="true" className={className} strokeWidth={2} />;
}

export function PlusIcon({
  className = "h-4 w-4 text-[#17233a]",
}: {
  className?: string;
}) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={className} fill="none" stroke="currentColor" strokeWidth="1.5">
      <path d="M8 3.5v9" strokeLinecap="round" />
      <path d="M3.5 8h9" strokeLinecap="round" />
    </svg>
  );
}

export function SearchIcon({
  className = "h-4 w-4 text-[#5d6b83]",
}: {
  className?: string;
}) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={className} fill="none" stroke="currentColor" strokeWidth="1.5">
      <circle cx="7" cy="7" r="3.75" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M9.85 9.85 13.5 13.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function BellIcon({
  active,
}: {
  active: boolean;
}) {
  const className = active ? "h-4 w-4 text-[#0969da]" : "h-4 w-4 text-[#5d6b83]";

  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={className} fill="none" stroke="currentColor" strokeWidth="1.5">
      <path d="M3.25 11.25h9.5c-.85-1-1.4-2.05-1.4-4.15 0-2.4-1.45-4.1-3.35-4.1S4.65 4.7 4.65 7.1c0 2.1-.55 3.15-1.4 4.15Z" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M6.25 12.5c.35.7 1.05 1.15 1.75 1.15s1.4-.45 1.75-1.15" strokeLinecap="round" />
    </svg>
  );
}

export function GitHubIcon({
  active = false,
}: {
  active?: boolean;
}) {
  // Same mark and 24px viewBox the reviewed sample renders via `.github-mark`.
  return (
    <svg className="github-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="currentColor">
      <path d="M12 .7C5.7.7.6 5.8.6 12.1c0 5 3.2 9.2 7.7 192.0.2.10.8-.3.8-.6v-2c-3.3.7-4-1.6-4-1.6-.5-1.4-1.3-1.8-1.3-1.8-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1.1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-5.9 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2.9-.3 2-.4 3-.4s2.1.1 3 .4c2.3-1.5 3.3-1.2 3.3-1.2.7 1.7.3 2.9.1 3.2.8.8 1.2 1.9 1.2 3.2 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.2c0 .3.2.7.8.6 4.5-1.5 7.7-5.8 7.7-10.7C23.4 5.8 18.3.7 12 .7Z" />
    </svg>
  );
}

export function HelpIcon({
  active = false,
}: {
  active?: boolean;
}) {
  const className = active ? "h-4 w-4 text-[#0969da]" : "h-4 w-4 text-[#5d6b83]";

  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={className} fill="none" stroke="currentColor" strokeWidth="1.5">
      <circle cx="8" cy="8" r="6.25" />
      <path d="M6.1 6.1a1.95 1.95 0 1 1 2.35 2.62c-.5.2-.7.6-.7 1.13v.3" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M7.75 12.15h.01" strokeLinecap="round" />
    </svg>
  );
}
