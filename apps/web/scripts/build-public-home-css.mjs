// One-off transform: scope the reviewed standalone sample stylesheet to the
// React landing page so apps/web renders the same composition and material.
// The generated file is committed; re-run this when the sample CSS changes.
import { readFileSync, writeFileSync } from "node:fs";

const SOURCE = "/Users/caoty/IdeaProjects/humanThread-design-samples/web-glass-2026m10/styles.css";
const TARGET = new URL("../src/app/components/public-home.css", import.meta.url);
const SCOPE = ".ht-public-home";

const source = readFileSync(SOURCE, "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");

function scopeSelector(selector) {
  return selector
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      if (part === "html" || part === "body" || part === ":root") return SCOPE;
      if (part.startsWith("body[")) return `${SCOPE}${part.slice(4)}`;
      if (part === "*") return `${SCOPE}, ${SCOPE} *`;
      if (part.startsWith(":")) return `${SCOPE}${part}`;
      return `${SCOPE} ${part}`;
    })
    .join(", ");
}

function transform(block) {
  let output = "";
  let cursor = 0;
  while (cursor < block.length) {
    const open = block.indexOf("{", cursor);
    if (open === -1) {
      output += block.slice(cursor);
      break;
    }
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
        output += `${prelude} {\n${transform(body)}}\n\n`;
      } else {
        output += `${prelude} {${body}}\n\n`;
      }
    } else {
      output += `${scopeSelector(prelude)} {${body}}\n\n`;
    }
    cursor = index;
  }
  return output;
}

const header = `/* Generated from the reviewed 2026M10 landing sample (styles.css).
   Scoped to .ht-public-home so the app keeps one landing composition.
   Rebuild with: node scripts/build-public-home-css.mjs */

`;

// Tailwind preflight sets `html { line-height: 1.5 }`; the reviewed sample
// inherits the UA `normal` baseline, which the sample's heading sizes rely on.
const pinnedBaseline = `.ht-public-home {
  line-height: normal;
}

`;

// Turbopack's CSS minifier drops the standard backdrop-filter when the
// -webkit- fallback follows it; keep the prefixed form first.
const css = transform(source).replace(
  /([ \t]*)backdrop-filter:([^;]+);\n([ \t]*)-webkit-backdrop-filter:([^;]+);/gu,
  "$1-webkit-backdrop-filter:$2;\n$1backdrop-filter:$2;",
);

writeFileSync(TARGET, header + pinnedBaseline + css);
console.log(`wrote ${TARGET.pathname}`);
