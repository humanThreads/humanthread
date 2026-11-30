import { describe, expect, it } from "vitest";

import { runRemoteConnector, type RemoteConnectorSpec } from "./plugin-remote-connector";

/**
 * 端到端验证：remote_connector 必须能真实调用外部 HTTPS 端点。
 *
 * 这里使用真实网络（不加 mock），因为阶段2 的验收标准就是
 * 「一个真实外部 API 能被智能体成功调用」。
 * 端点选 httpbin.org/post：它接受 POST 并回显请求体，
 * 可以同时验证「请求真的发出去了」和「响应被正确解析」。
 */
const spec: RemoteConnectorSpec = {
  packageId: "io.humanthread.examples.remote-health",
  version: "0.1.0",
  digest: "a".repeat(64),
  nodeType: "io.humanthread.examples.remote.health@1",
  baseUrl: "https://httpbin.org/post",
  timeoutMs: 15_000,
  networkPolicy: "internet",
};

describe("remote_connector 端到端（真实网络）", () => {
  it("真实调用外部 HTTPS 端点并拿到 JSON 结果", async () => {
    const result = await runRemoteConnector({
      spec,
      input: { probe: true },
      credential: null,
      traceId: "e2e-remote-connector",
      fetchImpl: fetch,
    });
    expect(result.ok, `调用失败：${result.ok ? "" : `${result.code} ${result.message}`}`).toBe(true);
    if (!result.ok) return;
    // httpbin 会回显我们发送的 body，可证明请求真的到达了外部服务。
    expect(result.output).toBeTypeOf("object");
    expect(result.output).not.toBeNull();
    const echoed = result.output as { json?: { nodeType?: string } };
    expect(echoed.json?.nodeType).toBe(spec.nodeType);
  }, 30_000);

  it("真实端点在不可达地址上返回脱敏错误（不泄漏内网）", async () => {
    const result = await runRemoteConnector({
      spec: { ...spec, baseUrl: "https://127.0.0.1:9/health" },
      input: {},
      credential: null,
      fetchImpl: fetch,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // SSRF 防护应在发请求前就拒绝。
    expect(result.code).toBe("remote_connector_endpoint_rejected");
  });
});
