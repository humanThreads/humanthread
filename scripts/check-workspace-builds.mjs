#!/usr/bin/env node
/**
 * 构建一致性预检。
 *
 * 背景：apps/web 通过 workspace 引用 packages/db 的 dist 产物。
 * 若只改源码却没重建 dist，包内测试会通过，但 web 端仍跑旧代码，
 * 导致「测试全绿、真机行为不对」——这在本项目真实发生过：
 * db 的 remote_connector 分支改动未进 dist，端点策略始终读不到。
 *
 * 本脚本检查关键产物是否比源码新；旧则失败。
 */

import { statSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

// 覆盖所有会被其它包以 workspace 方式引用的构建产物包。
// 遗漏任何一个都可能造成「改了源码、下游仍跑旧代码」。
const checks = [
  { pkg: "packages/db", entry: "dist/plugin-installations.js", sources: "src" },
  { pkg: "packages/plugin-sdk", entry: "dist/index.js", sources: "src" },
  { pkg: "packages/shared", entry: "dist/index.js", sources: "src" },
  { pkg: "packages/orchestration-core", entry: "dist/index.js", sources: "src" },
  { pkg: "packages/cli-wrapper", entry: "dist/worker/worker-runtime.js", sources: "src" },
  { pkg: "packages/workflow-core", entry: "dist/index.js", sources: "src" },
  { pkg: "packages/workbench-client", entry: "dist/index.js", sources: "src" },
  { pkg: "packages/project-loop-sync", entry: "dist/index.js", sources: "src" },
  { pkg: "packages/live-session-journal", entry: "dist/index.js", sources: "src" },
  { pkg: "packages/knowledge-indexer", entry: "dist/index.js", sources: "src" },
  { pkg: "apps/plugin-connector", entry: "dist/service.js", sources: "src" },
];

function newestMtime(directory) {
  let newest = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else newest = Math.max(newest, statSync(absolute).mtimeMs);
    }
  };
  walk(directory);
  return newest;
}

let failed = false;
for (const check of checks) {
  const entryPath = join(check.pkg, check.entry);
  const sourcesPath = join(check.pkg, check.sources);
  if (!existsSync(entryPath) || !existsSync(sourcesPath)) {
    console.log(`SKIP ${check.pkg}（缺少 ${check.entry}）`);
    continue;
  }
  const built = statSync(entryPath).mtimeMs;
  const source = newestMtime(sourcesPath);
  if (source > built) {
    console.log(`STALE ${check.pkg}：源码比 ${check.entry} 新，请先 pnpm --filter ... build`);
    failed = true;
  } else {
    console.log(`OK    ${check.pkg}`);
  }
}
if (failed) {
  console.log("\n存在过期产物：web 端会引用旧代码，验证结论不可信。");
  process.exitCode = 1;
}
