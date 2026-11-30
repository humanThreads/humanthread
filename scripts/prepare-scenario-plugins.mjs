#!/usr/bin/env node
/**
 * 生成业务场景插件的运行时入口占位文件。
 *
 * 背景：仓库 .gitignore 忽略 `dist/`，但插件包的 `runtime.entry` 必须指向
 * 一个真实存在的文件，否则 `ht-plugin validate` 在干净检出上会失败
 * （与 video-trim 示例同样的约束，见 scripts/workspace-test-build.test.mjs）。
 *
 * remote_connector 不执行本地代码，因此这里只写入一个空的 ES 模块占位，
 * 真正的调用由适配服务（apps/plugin-connector）承接。
 */
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCENARIOS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "examples/plugins/scenarios");
const ENTRY_SOURCE = "// remote_connector: 调用由 HumanThread 适配服务执行，本文件不承载业务逻辑。\nexport {};\n";

export async function prepareScenarioPluginEntries({ root = SCENARIOS_ROOT } = {}) {
  const written = [];
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const target = join(root, entry.name, "dist", "index.js");
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, ENTRY_SOURCE);
    written.push(target);
  }
  return written;
}

if (process.argv[1] && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href) {
  const written = await prepareScenarioPluginEntries();
  process.stdout.write(`prepared ${written.length} scenario plugin entries\n`);
}
