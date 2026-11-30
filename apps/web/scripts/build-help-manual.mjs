// Extract the reviewed 2026M10 help document into structured data so the React
// help center renders the same content the sample verified.
import { readFileSync, writeFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const SOURCE = "/Users/caoty/IdeaProjects/humanThread-design-samples/web-glass-2026m10/help.html";
const TARGET = new URL("../src/app/help/help-manual-data.ts", import.meta.url);

const dom = new JSDOM(readFileSync(SOURCE, "utf8"));
const { document } = dom.window;

const inline = (node) => {
  let out = "";
  for (const child of node.childNodes) {
    if (child.nodeType === 3) out += child.textContent;
    else if (child.nodeType === 1) {
      const tag = child.tagName.toLowerCase();
      if (tag === "code") out += `\`${child.textContent.trim()}\``;
      else if (tag === "br") out += " ";
      else out += inline(child);
    }
  }
  return out.replace(/\s+/gu, " ").trim();
};

const parseBlock = (element) => {
  const className = typeof element.className === "string" ? element.className : "";
  const tag = element.tagName.toLowerCase();

  if (tag === "table") {
    return {
      kind: "table",
      variant: className.includes("help-closure") ? "closure" : "grid",
      head: [...element.querySelectorAll("thead th")].map(inline),
      rows: [...element.querySelectorAll("tbody tr")].map((row) => [...row.querySelectorAll("td")].map(inline)),
    };
  }
  if (className.includes("help-section-lead")) {
    return { kind: "lead", text: inline(element) };
  }
  if (className.includes("help-para")) {
    return { kind: "paragraph", text: inline(element) };
  }
  if (className.includes("help-list")) {
    return { kind: "list", items: [...element.querySelectorAll(":scope > li")].map(inline) };
  }
  if (className.includes("help-steps")) {
    return { kind: "steps", items: [...element.querySelectorAll(":scope > li")].map(inline) };
  }
  if (className.includes("help-note")) {
    return { kind: "note", text: inline(element) };
  }
  if (className.includes("help-code")) {
    return { kind: "code", text: element.textContent.replace(/\n{2,}/gu, "\n").trim() };
  }
  if (className.includes("help-flow")) {
    return { kind: "steps", items: [...element.querySelectorAll(":scope > span")].map(inline) };
  }
  if (className.includes("help-table")) {
    return {
      kind: "table",
      variant: "grid",
      head: [...element.querySelectorAll(".help-table__head > span")].map(inline),
      rows: [...element.querySelectorAll(".help-table__row")].map((row) =>
        [...row.querySelectorAll(":scope > span")].map(inline),
      ),
    };
  }
  if (className.includes("help-surface-line")) {
    const links = [...element.querySelectorAll("a")].map((link) => inline(link));
    return links.length > 0 ? { kind: "paragraph", text: `对应界面：${links.join("、")}` } : null;
  }
  return null;
};

const divisions = [];
for (const article of document.querySelectorAll("[data-help-group]")) {
  const head = article.querySelector(".help-section-head");
  const title = inline(head.querySelector("h2"));
  const tagline = inline(head.querySelector("small"));
  const sections = [{ id: article.id, title: "", blocks: [] }];
  let current = sections[0];

  for (const node of article.children) {
    if (node.classList.contains("help-section-head")) continue;
    const tag = node.tagName.toLowerCase();
    if (tag === "h3") {
      current = { id: node.id || "", title: inline(node), blocks: [] };
      sections.push(current);
      continue;
    }
    if (tag === "h4") {
      current.blocks.push({ kind: "menu", id: node.id || "", title: inline(node), blocks: [] });
      continue;
    }
    const parsed = parseBlock(node);
    if (!parsed) continue;
    const last = current.blocks.at(-1);
    if (last?.kind === "menu") last.blocks.push(parsed);
    else current.blocks.push(parsed);
  }

  divisions.push({
    id: article.id,
    title,
    tagline,
    sections: sections.filter((section) => section.blocks.length > 0),
  });
}

const output = `// Generated from the reviewed 2026M10 help sample. Do not hand-edit blocks;
// rebuild with: node scripts/build-help-manual.mjs
export type HelpManualLeafBlock =
  | { kind: "lead"; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "steps"; items: string[] }
  | { kind: "table"; variant: "grid" | "closure"; head: string[]; rows: string[][] }
  | { kind: "code"; text: string }
  | { kind: "note"; text: string };

export type HelpManualBlock =
  | HelpManualLeafBlock
  | { kind: "menu"; id: string; title: string; blocks: HelpManualLeafBlock[] };

export interface HelpManualSection {
  id: string;
  title: string;
  blocks: HelpManualBlock[];
}

export interface HelpManualDivision {
  id: string;
  title: string;
  tagline: string;
  sections: HelpManualSection[];
}

export const HELP_MANUAL: readonly HelpManualDivision[] = ${JSON.stringify(divisions, null, 2)};
`;

writeFileSync(TARGET, output);
console.log(
  JSON.stringify(
    divisions.map((division) => ({
      id: division.id,
      sections: division.sections.length,
      blocks: division.sections.reduce((total, section) => total + section.blocks.length, 0),
    })),
  ),
);
