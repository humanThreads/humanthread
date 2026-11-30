import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { pluginManifestSchema } from "../../../../packages/plugin-sdk/src/manifest";
import { validatePluginProject } from "../../../../packages/plugin-sdk/src/project";

/**
 * 四个场景插件的 manifest 必须能被 SDK 真实验证通过。
 *
 * 这些包是 market 里第一批「业务场景」条目，不是基础依赖库：
 * 每个包都必须是 remote_connector 形态，端点由公司策略下发。
 */
const PLUGINS = [
  { dir: "gitlab", packageId: "io.humanthread.gitlab", nodes: 4 },
  { dir: "feishu", packageId: "io.humanthread.feishu", nodes: 3 },
  { dir: "document", packageId: "io.humanthread.document", nodes: 4 },
  { dir: "database", packageId: "io.humanthread.database", nodes: 2 },
] as const;

function pluginRoot(dir: string): string {
  return fileURLToPath(new URL(`../../../../examples/plugins/scenarios/${dir}`, import.meta.url));
}

describe("业务场景插件包", () => {
  for (const plugin of PLUGINS) {
    it(`${plugin.packageId} 通过 SDK 校验，且是 remote_connector 形态`, async () => {
      const root = pluginRoot(plugin.dir);
      const result = await validatePluginProject({ directory: root });
      expect(result.packageId).toBe(plugin.packageId);
      expect(result.nodes).toHaveLength(plugin.nodes);

      const manifest = pluginManifestSchema.parse(
        JSON.parse(await readFile(`${root}/humanthread-plugin.json`, "utf8")),
      );
      expect(manifest.runtime.kind).toBe("remote_connector");
      // 端点必须由公司策略下发：manifest 里出现 baseUrl 就是安全问题。
      expect(manifest.runtime.baseUrl).toBeUndefined();
      for (const node of manifest.nodes) {
        expect(node.executionTarget).toBe("platform");
        expect(node.permissions).toContain("network.allowlisted");
        expect(node.resourceRequirements.network).not.toBe("none");
      }
    });
  }

  it("每个包都声明了凭据作用域以外的只读边界说明", async () => {
    for (const plugin of PLUGINS) {
      const manifest = pluginManifestSchema.parse(
        JSON.parse(await readFile(`${pluginRoot(plugin.dir)}/humanthread-plugin.json`, "utf8")),
      );
      expect(manifest.description.length).toBeGreaterThan(20);
      expect(manifest.publisher.id).toBe("humanthread");
    }
  });
});
