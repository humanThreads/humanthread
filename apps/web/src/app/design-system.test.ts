import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const appDirectory = fileURLToPath(new URL(".", import.meta.url));
const globalsCss = readFileSync(new URL("./globals.css", import.meta.url), "utf8");

const REQUIRED_TOKENS = [
  "--ht-ink: #17233a",
  "--ht-ink-soft: #33425c",
  "--ht-muted: #5d6b83",
  "--ht-paper: #eef3fa",
  "--ht-raised: #fbfdff",
  "--ht-line: #ccd5e1",
  "--ht-line-soft: #dde4ee",
  "--ht-strong-line: #97a5b7",
  "--ht-signal: #0969da",
  "--ht-signal-strong: #0550ae",
] as const;

const LEGACY_PALETTE =
  /#(?:24292f|1f2328|57606a|59636e|6e7781|d0d7de|d8dee4|f6f8fa|eef1f4|eaeef2|8c959f)(?:[0-9a-f]{2})?(?![0-9a-f])/giu;

function walk(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return walk(path);
    if (entry.name.includes(".test.")) return [];
    return /\.(?:tsx?|css)$/u.test(entry.name) ? [path] : [];
  });
}

describe("HumanThread 2026M10 glass design system", () => {
  it("defines the shared glass tokens in globals.css", () => {
    for (const token of REQUIRED_TOKENS) {
      expect(globalsCss).toContain(token);
    }
    expect(globalsCss).toMatch(/--ht-glass-fill:\s*rgba\(/u);
    expect(globalsCss).toMatch(/--ht-glass-border:\s*rgba\(/u);
    expect(globalsCss).toMatch(/--ht-glass-shadow:\s*0/u);
    expect(globalsCss).toMatch(/--ht-glass-blur:\s*\d+px/u);
    expect(globalsCss).toMatch(/--ht-radius-panel:\s*\d+px/u);
  });

  it("ships a reusable glass surface recipe with backdrop blur", () => {
    expect(globalsCss).toMatch(/\.ht-glass-panel\s*\{[^}]*backdrop-filter:/su);
    expect(globalsCss).toMatch(/\.ht-glass-header\s*\{[^}]*backdrop-filter:/su);
    expect(globalsCss).toMatch(/\.ht-glass-panel\s*\{[^}]*border:\s*1px solid var\(--ht-glass-border\)/su);
  });

  it("maps the tokens into Tailwind theme colors", () => {
    expect(globalsCss).toContain("--color-ink: var(--ht-ink)");
    expect(globalsCss).toContain("--color-muted: var(--ht-muted)");
    expect(globalsCss).toContain("--color-paper: var(--ht-paper)");
    expect(globalsCss).toContain("--color-line: var(--ht-line)");
    expect(globalsCss).toContain("--color-signal: var(--ht-signal)");
    expect(globalsCss).toContain("--color-white: var(--ht-raised)");
  });

  it("keeps body and html on the tinted paper field", () => {
    expect(globalsCss).toMatch(/html\s*\{[^}]*background:\s*var\(--ht-paper\)/su);
    expect(globalsCss).toMatch(/body\s*\{[^}]*var\(--ht-paper\)/su);
  });

  it("removes the legacy workbench palette from UI sources", () => {
    // The three generated stylesheets are transformed from the reviewed sample
    // and are allowed to keep its literal colour values.
    const generated = new Set(["dashboard.css", "public-home.css", "help-center.css"]);
    const offenders = walk(appDirectory)
      .filter((path) => !generated.has(path.split("/").at(-1) ?? ""))
      .map((path) => ({ path, matches: readFileSync(path, "utf8").match(LEGACY_PALETTE) ?? [] }))
      .filter((entry) => entry.matches.length > 0)
      .map((entry) => `${relative(appDirectory, entry.path)}: ${entry.matches.join(", ")}`);

    expect(offenders).toEqual([]);
  });

  it("applies the reviewed workbench chrome classes", () => {
    const shell = readFileSync(new URL("./components/workbench-shell.tsx", import.meta.url), "utf8");
    expect(shell).toContain("dashboard-global-header");
    expect(shell).toContain("dashboard-rail");
    expect(shell).toContain("dashboard.css");

    const chrome = readFileSync(new URL("./components/workbench-chrome.tsx", import.meta.url), "utf8");
    expect(chrome).toContain("dashboard-space-switcher");
    expect(chrome).toContain("dashboard-search");
    expect(chrome).toContain("dashboard-user-button");
  });

  it("keeps the report range switches and the 应用 action on the reviewed control recipe", () => {
    // The report filters are a <header> inside .dashboard-view-panel, so the
    // generic panel-header link rule would underline the range switches on
    // hover unless the scoped segmented-control recipe wins. The project form
    // must also keep its action at its natural width instead of shrinking.
    const bridge = readFileSync(new URL("./components/dashboard-content.css", import.meta.url), "utf8");
    const generated = readFileSync(new URL("./components/dashboard.css", import.meta.url), "utf8");

    for (const sheet of [bridge, generated]) {
      const rangeRule = sheet.match(
        /\.ht-dashboard \.dashboard-report-workspace \.dashboard-report-controls \.dashboard-report-range > a:hover,[^{]*\{([^}]*)\}/su,
      );
      expect(rangeRule).not.toBeNull();
      expect(rangeRule?.[1]).toMatch(/text-decoration:\s*none/u);
      expect(rangeRule?.[1]).not.toMatch(/text-decoration:\s*underline/u);
      expect(rangeRule?.[1]).toMatch(/color:\s*var\(--ink\)/u);

      const activeRangeRule = sheet.match(
        /\.ht-dashboard \.dashboard-report-workspace \.dashboard-report-controls \.dashboard-report-range > a\[aria-pressed="true"\][^{]*\{([^}]*)\}/su,
      );
      expect(activeRangeRule).not.toBeNull();
      expect(activeRangeRule?.[1]).toMatch(/background:\s*var\(--signal-soft\)/u);
      expect(activeRangeRule?.[1]).toMatch(/color:\s*var\(--blue\)/u);

      const actionRule = sheet.match(
        /\.ht-dashboard \.dashboard-report-controls__project \.dashboard-secondary-button,\s*\.ht-dashboard \.dashboard-report-controls__project \.dashboard-filter-button \{([^}]*)\}/su,
      );
      expect(actionRule).not.toBeNull();
      expect(actionRule?.[1]).toMatch(/flex:\s*none/u);
      expect(actionRule?.[1]).toMatch(/white-space:\s*nowrap/u);

      expect(sheet).toMatch(
        /\.ht-dashboard \.dashboard-report-controls__project \.dashboard-field \{\s*flex:\s*1 1 180px;/su,
      );
    }
  });

  it("keeps settings-form fields stacked instead of the compact toolbar recipe", () => {
    const bridge = readFileSync(new URL("./components/dashboard-content.css", import.meta.url), "utf8");
    const generated = readFileSync(new URL("./components/dashboard.css", import.meta.url), "utf8");

    for (const sheet of [bridge, generated]) {
      const fieldRule = sheet.match(
        /\.ht-dashboard \.dashboard-settings-form > \.dashboard-field \{([^}]*)\}/su,
      );
      expect(fieldRule).not.toBeNull();
      expect(fieldRule?.[1]).toMatch(/display:\s*grid/u);
      expect(fieldRule?.[1]).toMatch(/min-height:\s*0/u);
      expect(fieldRule?.[1]).toMatch(/border:\s*0/u);
      expect(fieldRule?.[1]).toMatch(/background:\s*transparent/u);

      const controlRule = sheet.match(
        /\.ht-dashboard \.dashboard-settings-form > \.dashboard-field :is\(input, select, textarea\)[^{]*\{([^}]*)\}/su,
      );
      expect(controlRule).not.toBeNull();
      expect(controlRule?.[1]).toMatch(/width:\s*100%/u);
      expect(controlRule?.[1]).toMatch(/min-height:\s*36px/u);
      expect(controlRule?.[1]).toMatch(/border:\s*1px solid var\(--line\)/u);
      expect(controlRule?.[1]).toMatch(/background:\s*rgba\(255, 255, 255, 0\.44\)/u);
    }
  });

  it("renders the template list view as compact scan rows", () => {
    const bridge = readFileSync(new URL("./components/dashboard-content.css", import.meta.url), "utf8");
    const generated = readFileSync(new URL("./components/dashboard.css", import.meta.url), "utf8");

    for (const sheet of [bridge, generated]) {
      const rowRule = sheet.match(
        /\.ht-dashboard \.dashboard-template-results--list \.dashboard-template-card \{([^}]*)\}/su,
      );
      expect(rowRule).not.toBeNull();
      expect(rowRule?.[1]).toMatch(/display:\s*grid/u);
      expect(rowRule?.[1]).toMatch(/grid-template-columns:\s*minmax\(260px, 1\.4fr\)/u);
      expect(rowRule?.[1]).toMatch(/border-radius:\s*0/u);
      expect(rowRule?.[1]).toMatch(/padding:\s*10px 12px/u);

      expect(sheet).toMatch(
        /grid-template-areas:\s*"head meta actions"\s*"description meta actions"/u,
      );
      expect(sheet).toMatch(
        /\.ht-dashboard \.dashboard-template-list-head \{([^}]*)\}/su,
      );
    }
  });

  it("keeps the task detail body transparent and aligned to the reviewed field grid", () => {
    const bridge = readFileSync(new URL("./components/dashboard-content.css", import.meta.url), "utf8");
    const generated = readFileSync(new URL("./components/dashboard.css", import.meta.url), "utf8");

    for (const sheet of [bridge, generated]) {
      expect(sheet).toMatch(
        /\.ht-dashboard \.dashboard-view \.dashboard-task-detail__page-body \{([^}]*)\}/su,
      );
      expect(sheet).toMatch(
        /\.ht-dashboard \.dashboard-view \.dashboard-task-detail__page-body \{([^}]*grid-template-rows:\s*auto auto minmax\(0, 1fr\)[^}]*)\}/su,
      );
      expect(sheet).toMatch(
        /\.ht-dashboard \.dashboard-view \.dashboard-task-detail \.dashboard-detail-header \{([^}]*background:\s*transparent[^}]*)\}/su,
      );
      expect(sheet).toMatch(
        /\.ht-dashboard \.dashboard-view \.dashboard-task-detail--panel \.dashboard-detail-fields \{([^}]*grid-template-columns:\s*repeat\(3, minmax\(0, 1fr\)\)[^}]*)\}/su,
      );
      expect(sheet).toMatch(
        /\.ht-dashboard \.dashboard-view \.dashboard-detail-side > \*,[^{]*\{([^}]*width:\s*100%[^}]*min-width:\s*0[^}]*)\}/su,
      );
      expect(sheet).toMatch(
        /\.ht-dashboard \.dashboard-view \.dashboard-task-editor \.ProseMirror \{([^}]*max-width:\s*78ch[^}]*margin:\s*0[^}]*)\}/su,
      );
      expect(sheet).toMatch(
        /\.ht-dashboard \.dashboard-view \.dashboard-task-content-read \{([^}]*display:\s*grid[^}]*)\}/su,
      );
      expect(sheet).toMatch(
        /\.ht-dashboard \.dashboard-view \.dashboard-detail-readonly \.document-markdown h2 \{([^}]*font-size:\s*18px[^}]*line-height:\s*31\.5px[^}]*)\}/su,
      );
      expect(sheet).toMatch(
        /\.ht-dashboard \.dashboard-view \.dashboard-task-editor--page,[^{]*\.dashboard-task-editor--page \[data-task-editor-scroll\] \{([^}]*overflow:\s*visible[^}]*)\}/su,
      );
    }
  });

  it("does not nest the live-session three-pane layout inside the legacy dashboard grid", () => {
    // The live-session page owns its three panes in .tui-layout. Giving the
    // outer .dashboard-live wrapper the legacy 236px/1fr/268px grid confines
    // that inner layout to the first 236px column and collapses the terminal.
    const bridge = readFileSync(new URL("./components/dashboard-content.css", import.meta.url), "utf8");
    const generated = readFileSync(new URL("./components/dashboard.css", import.meta.url), "utf8");

    for (const sheet of [bridge, generated]) {
      const rules = [...sheet.matchAll(/\.ht-dashboard \.dashboard-live \{([^}]*)\}/gu)].map((match) => match[1] ?? "");
      expect(rules.length).toBeGreaterThan(0);
      expect(rules.join("\n")).not.toMatch(/grid-template-columns:\s*236px/u);
      expect(rules.join("\n")).toMatch(/display:\s*block/u);
    }
  });

  it("keeps primary action buttons on the blue signal instead of the old green", () => {
    const offenders = walk(appDirectory)
      .flatMap((path) =>
        readFileSync(path, "utf8")
          .split("\n")
          .filter((line) => line.includes("hover:bg-[#1a7f37]"))
          .map((line) => `${relative(appDirectory, path)}: ${line.trim().slice(0, 80)}`),
      );

    expect(offenders).toEqual([]);
  });
});
