import {
  WORKBENCH_NAV_ALIASES,
  WORKBENCH_NAV_ITEMS,
  type WorkbenchNavKey,
} from "../../app/components/workbench-nav";

// The reviewed workbench shows an uppercase English eyebrow above every page
// title. Keep the mapping in one place so all routes stay consistent.
const WORKBENCH_PAGE_EYEBROWS: Record<WorkbenchNavKey, string> = {
  workbench: "WORKBENCH",
  tasks: "TASK CENTER",
  conversations: "CONVERSATIONS",
  notifications: "NOTIFICATIONS",
  projects: "PROJECTS",
  plugins: "EXTENSIONS",
  team: "TEAM",
  documents: "DOCUMENTS",
  reports: "REPORTS",
  templates: "TEMPLATES",
  settings: "SETTINGS",
};

export function getWorkbenchShellEyebrow(activeKey: string): string {
  const resolvedKey = WORKBENCH_NAV_ALIASES[activeKey] ?? activeKey;
  const item = WORKBENCH_NAV_ITEMS.find((candidate) => candidate.key === resolvedKey);
  if (!item) return "WORKBENCH";
  return WORKBENCH_PAGE_EYEBROWS[item.key];
}
