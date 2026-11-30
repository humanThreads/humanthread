import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [codexVersion, dshVersion, claudeVersion] = process.argv.slice(2);
if (!codexVersion || !dshVersion || !claudeVersion) {
  throw new Error("provider runtime probe requires codex, dsh and Claude SDK versions");
}

const root = dirname(fileURLToPath(import.meta.url));
const cliRuntimeRoot = join(root, "packages", "cli-wrapper");

function versionOf(command, args) {
  return execFileSync(command, args, { encoding: "utf8" }).trim();
}

let codexBaseline = null;
try {
  codexBaseline = versionOf("codex", ["--version"]);
} catch {
  // Codex 是 L2 工具链，由网关安装；基础镜像允许不带 baseline。
}
if (codexBaseline !== null && codexBaseline !== `codex-cli ${codexVersion}`) {
  throw new Error("Codex runtime version does not match the image contract");
}
let dshBaseline = null;
try {
  dshBaseline = versionOf("dsh", ["--version"]);
} catch {
  // DeepSeek Harness 是 L2 工具链，由网关安装；基础镜像允许不带 baseline。
}
if (dshBaseline !== null && dshBaseline !== dshVersion) {
  throw new Error("DeepSeek Harness version does not match the image contract");
}

const requireFromCliRuntime = createRequire(join(cliRuntimeRoot, "package.json"));
const claudeEntryPath = requireFromCliRuntime.resolve("@anthropic-ai/claude-agent-sdk");
const claudePackagePath = join(dirname(claudeEntryPath), "package.json");
const claudePackage = JSON.parse(
  await import("node:fs/promises").then(({ readFile }) => readFile(claudePackagePath, "utf8")),
);
if (claudePackage.version !== claudeVersion) {
  throw new Error("Claude Agent SDK version does not match the image contract");
}
const claudeModule = await import(pathToFileURL(claudeEntryPath).href);
if (typeof claudeModule.query !== "function") {
  throw new Error("Claude Agent SDK does not expose query()");
}

console.log(JSON.stringify({
  codex: codexVersion,
  deepseek: dshVersion,
  claude: claudeVersion,
  status: "ok",
}));
