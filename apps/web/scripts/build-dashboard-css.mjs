// Extract the reviewed 2026M10 workbench rules from the standalone sample
// stylesheet and scope them to .ht-dashboard.
import { readFileSync, writeFileSync } from "node:fs";

const SOURCE = "/Users/caoty/IdeaProjects/humanThread-design-samples/web-glass-2026m10/pages.css";
const TARGET = new URL("../src/app/components/dashboard.css", import.meta.url);
const CONTENT_BRIDGE = new URL("../src/app/components/dashboard-content.css", import.meta.url);
const SCOPE = ".ht-dashboard";

const KEEP = [
  /^:root$/u,
  // The reviewed sheet uses a few id-scoped rules (#dashboard-page-eyebrow,
  // #dashboard-view ...). Dropping them silently changes the layout.
  /^#dashboard-/u,
  /^\.dashboard-/u,
  /^\.glass-/u,
  /^\.github-mark/u,
  /^body\[data-/u,
  /^\[data-/u,
];

const source = readFileSync(SOURCE, "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");

function scopeSelector(selector) {
  return selector
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      if (part === ":root") return SCOPE;
      if (part.startsWith("body[")) return `${SCOPE}${part.slice(4)}`;
      if (part.startsWith("#dashboard-")) return `${SCOPE} ${part}`;
      return `${SCOPE} ${part}`;
    })
    .join(", ");
}

// Keep only the selector-list parts this app renders. Dropping the whole rule
// when one part is unknown would silently remove shared rules (buttons, glass
// surfaces) just because they also mention an element we do not use.
function keptSelectors(prelude) {
  return prelude
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .filter((part) => KEEP.some((pattern) => pattern.test(part)));
}

function transform(block) {
  let output = "";
  let cursor = 0;
  while (cursor < block.length) {
    const open = block.indexOf("{", cursor);
    if (open === -1) break;
    const prelude = block.slice(cursor, open).trim();
    let depth = 1;
    let index = open + 1;
    for (; index < block.length && depth > 0; index += 1) {
      if (block[index] === "{") depth += 1;
      else if (block[index] === "}") depth -= 1;
    }
    const body = block.slice(open + 1, index - 1);
    if (prelude.startsWith("@")) {
      if (/^@(media|supports|container)/u.test(prelude)) {
        const inner = transform(body);
        if (inner.trim()) output += `${prelude} {\n${inner}}\n\n`;
      }
    } else {
      const kept = keptSelectors(prelude);
      if (kept.length > 0) output += `${scopeSelector(kept.join(", "))} {${body}}\n\n`;
    }
    cursor = index;
  }
  return output;
}

const header = `/* Generated from the reviewed 2026M10 workbench sample (pages.css).
   Scoped to .ht-dashboard. Rebuild with: node scripts/build-dashboard-css.mjs */

`;

// pages.css sets `body { line-height: 1.5 }`; Tailwind preflight would leave the
// page on `normal`, which shifts every text block in the workbench.
const pinned = `${SCOPE} {
  min-height: 100dvh;
  background: var(--paper);
  color: var(--ink);
  line-height: 1.5;
}

/* The page field behind the glass must be the reviewed paper colour, not the
   landing palette the global stylesheet sets on <body>. */
body:has(> ${SCOPE}), body:has(${SCOPE}) {
  background: #f2f5fa;
}

/* pages.css leaves <small> on the UA default (font-size: smaller); Tailwind
   preflight pins it to 80%, which shrinks every eyebrow and meta label. */
${SCOPE} small {
  font-size: smaller;
}

${SCOPE} .dashboard-search input {
  padding: 1px 2px;
}

/* The search is a real GET form; the wrapper carries the flex slot that the
   sample assigns directly to the label. */
${SCOPE} .dashboard-search-form {
  display: flex;
  min-width: 0;
  flex: 0 1 340px;
  margin-left: auto;
}

${SCOPE} .dashboard-search-form .dashboard-search {
  width: 100%;
  margin-left: 0;
}

`;

const css = transform(source).replace(
  /([ \t]*)backdrop-filter:([^;]+);\n([ \t]*)-webkit-backdrop-filter:([^;]+);/gu,
  "$1-webkit-backdrop-filter:$2;\n$1backdrop-filter:$2;",
);

// The page bodies are still Tailwind markup; the bridge reapplies the sample's
// type ramp, control scale and glass fills inside the content region.
const bridge = readFileSync(CONTENT_BRIDGE, "utf8");
const bridgeHeader = `/* Content-surface bridge: reviewed type ramp, control scale and glass fills
   for the utility-class page bodies. See scripts/build-dashboard-css.mjs. */

`;

writeFileSync(TARGET, bridgeHeader + bridge + "\n" + header + pinned + css);
console.log(`wrote ${TARGET.pathname}`);
