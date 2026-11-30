// Extract the reviewed 2026M10 help-center rules from the standalone sample
// stylesheet and scope them to .ht-help so apps/web renders the same document.
import { readFileSync, writeFileSync } from "node:fs";

const SOURCE = "/Users/caoty/IdeaProjects/humanThread-design-samples/web-glass-2026m10/pages.css";
const TARGET = new URL("../src/app/help/help-center.css", import.meta.url);
const SCOPE = ".ht-help";

const KEEP = [
  /^:root$/u,
  /^\.help-/u,
  /^\.glass-/u,
  /^\.page-/u,
  /^\.header-icon-link/u,
  /^\.github-mark/u,
  /^\[data-help-/u,
];

const source = readFileSync(SOURCE, "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");

function scopeSelector(selector) {
  return selector
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => (part === ":root" ? SCOPE : `${SCOPE} ${part}`))
    .join(", ");
}

function keepRule(prelude) {
  return prelude
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .every((part) => KEEP.some((pattern) => pattern.test(part)));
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
    } else if (keepRule(prelude)) {
      output += `${scopeSelector(prelude)} {${body}}\n\n`;
    }
    cursor = index;
  }
  return output;
}

const header = `/* Generated from the reviewed 2026M10 help-center sample (pages.css).
   Scoped to .ht-help. Rebuild with: node scripts/build-help-css.mjs */

`;

// pages.css sets `body { line-height: 1.5 }`; Tailwind preflight would
// otherwise leave nested text on a different baseline.
const pinned = `${SCOPE} {
  line-height: 1.5;
}

/* Tailwind preflight zeroes input padding; the reviewed search field keeps the
   UA default so the field height matches the sample. */
${SCOPE} .help-search input {
  padding: 1px 2px;
}

`;

const css = transform(source).replace(
  /([ \t]*)backdrop-filter:([^;]+);\n([ \t]*)-webkit-backdrop-filter:([^;]+);/gu,
  "$1-webkit-backdrop-filter:$2;\n$1backdrop-filter:$2;",
);

writeFileSync(TARGET, header + pinned + css);
console.log(`wrote ${TARGET.pathname}`);
