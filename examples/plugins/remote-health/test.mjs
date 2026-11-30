import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

/**
 * remote_connector 示例的边界断言。
 *
 * 历史教训：这里原本断言「manifest 声明了 baseUrl」，那是旧设计。
 * 端点改由公司策略下发后，manifest 里写 baseUrl 会被直接校验失败
 * （`remote_connector runtime values are provisioned by company policy`），
 * 因为插件作者无权决定数据发往哪个地址。断言必须跟着设计走。
 */
test("manifest is a remote_connector and never declares its own endpoint", async () => {
  const manifest = JSON.parse(await readFile(new URL("./humanthread-plugin.json", import.meta.url), "utf8"));
  assert.equal(manifest.runtime.kind, "remote_connector");
  assert.equal(manifest.runtime.baseUrl, undefined, "端点只能来自公司策略，manifest 不得声明 baseUrl");
  assert.equal(manifest.runtime.image, undefined, "remote_connector 不加载镜像");
});

test("node declares the network permission required by the executor", async () => {
  const manifest = JSON.parse(await readFile(new URL("./humanthread-plugin.json", import.meta.url), "utf8"));
  const node = manifest.nodes[0];
  // Worker 执行前会强制校验；缺失会被 plugin_permission_denied 拒绝。
  assert.ok(node.permissions.includes("network.allowlisted"));
  assert.notEqual(node.resourceRequirements.network, "none");
  // remote_connector 的执行目标固定为 platform，不能在 Worker 本地跑。
  assert.equal(node.executionTarget, "platform");
});
