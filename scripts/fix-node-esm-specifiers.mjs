import { access, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? "");
if (!process.argv[2]) throw new Error("Usage: node scripts/fix-node-esm-specifiers.mjs <dist-directory>");

async function listJavaScriptFiles(directory) {
  const entries = await readdir(directory);
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry);
    const metadata = await stat(path);
    if (metadata.isDirectory()) files.push(...await listJavaScriptFiles(path));
    else if (path.endsWith(".js")) files.push(path);
  }
  return files;
}

async function withJavaScriptExtension(sourceFile, specifier) {
  if (!specifier.startsWith(".") || extname(specifier)) return specifier;
  const target = resolve(dirname(sourceFile), specifier);
  try {
    await access(`${target}.js`);
    return `${specifier}.js`;
  } catch {
    try {
      await access(join(target, "index.js"));
      return `${specifier.replace(/\/$/u, "")}/index.js`;
    } catch {
      return specifier;
    }
  }
}

for (const file of await listJavaScriptFiles(root)) {
  const source = await readFile(file, "utf8");
  let updated = source;
  for (const match of source.matchAll(/((?:from\s+|import\s*)["'])(\.{1,2}\/[^"']+)(["'])/gu)) {
    const specifier = match[2];
    const replacement = await withJavaScriptExtension(file, specifier);
    if (replacement !== specifier) updated = updated.replace(`${match[1]}${specifier}${match[3]}`, `${match[1]}${replacement}${match[3]}`);
  }
  for (const match of source.matchAll(/((?:import\s*\(\s*)["'])(\.{1,2}\/[^"']+)(["']\s*\))/gu)) {
    const specifier = match[2];
    const replacement = await withJavaScriptExtension(file, specifier);
    if (replacement !== specifier) updated = updated.replace(`${match[1]}${specifier}${match[3]}`, `${match[1]}${replacement}${match[3]}`);
  }
  if (updated !== source) await writeFile(file, updated, "utf8");
}
