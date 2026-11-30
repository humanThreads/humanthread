import { describe, expect, it, vi } from "vitest";

import {
  buildRemoteConnectorRequest,
  remoteConnectorTimeoutMs,
  validateRemoteConnectorEndpoint,
  type RemoteConnectorSpec,
} from "./plugin-remote-connector";

const spec: RemoteConnectorSpec = {
  packageId: "com.example.crm",
  version: "1.0.0",
  digest: "a".repeat(64),
  nodeType: "crm.lead.query@1",
  baseUrl: "https://api.example.com",
  credentialHeader: "Authorization",
  credentialScheme: "Bearer",
  timeoutMs: 30_000,
  networkPolicy: "allowlisted",
};

describe("remote_connector 端点校验", () => {
  it("只接受 https，拒绝明文 http", () => {
    expect(validateRemoteConnectorEndpoint("https://api.example.com", "allowlisted").ok).toBe(true);
    const result = validateRemoteConnectorEndpoint("http://api.example.com", "allowlisted");
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("https");
  });

  it("网络策略为 none 时禁止任何外部调用", () => {
    const result = validateRemoteConnectorEndpoint("https://api.example.com", "none");
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("network");
  });

  it("拒绝内网/回环地址，防止 SSRF", () => {
    for (const url of ["https://127.0.0.1", "https://localhost", "https://192.0.2.10", "https://192.0.2.10", "https://169.254.169.254"]) {
      expect(validateRemoteConnectorEndpoint(url, "allowlisted").ok, url).toBe(false);
    }
  });
});

describe("remote_connector 请求构造", () => {
  it("凭据放在请求头，不进入 URL 与 body", () => {
    const request = buildRemoteConnectorRequest({
      spec,
      input: { email: "a@b.com" },
      credential: "secret-token-value",
    });
    expect(request.headers.Authorization).toBe("Bearer secret-token-value");
    expect(request.url).not.toContain("secret-token-value");
    expect(JSON.stringify(request.body)).not.toContain("secret-token-value");
  });

  it("没有凭据时不发送空的 Authorization 头", () => {
    const request = buildRemoteConnectorRequest({ spec, input: {}, credential: null });
    expect(request.headers.Authorization).toBeUndefined();
  });

  it("超时取插件声明与安全上限的较小值", () => {
    expect(remoteConnectorTimeoutMs(30_000)).toBe(30_000);
    // 插件声明过长的超时必须被上限截断，避免连接长期挂住。
    expect(remoteConnectorTimeoutMs(24 * 60 * 60 * 1000)).toBeLessThanOrEqual(120_000);
  });

  it("请求体包含 traceId 与 nodeType，便于对端审计", () => {
    const request = buildRemoteConnectorRequest({
      spec, input: { q: 1 }, credential: null, traceId: "trace-123",
    });
    expect(JSON.stringify(request.body)).toContain("crm.lead.query@1");
    expect(request.headers["x-humanthread-trace-id"]).toBe("trace-123");
  });
});

describe("remote_connector 执行失败必须可读", () => {
  it("端点不可达时返回可读错误码，不抛原始异常", async () => {
    const { runRemoteConnector } = await import("./plugin-remote-connector");
    const result = await runRemoteConnector({
      spec,
      input: {},
      credential: null,
      fetchImpl: vi.fn(async () => { throw new Error("ECONNREFUSED 192.0.2.10:443"); }) as unknown as typeof fetch,
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("remote_connector_unreachable");
    // 错误信息不得包含内部地址细节。
    expect(result.message).not.toContain("192.0.2.10");
  });

  it("非 2xx 时返回 remote_connector_http_error 并带状态码", async () => {
    const { runRemoteConnector } = await import("./plugin-remote-connector");
    const result = await runRemoteConnector({
      spec, input: {}, credential: null,
      fetchImpl: vi.fn(async () => new Response("nope", { status: 401 })) as unknown as typeof fetch,
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.code).toBe("remote_connector_http_error");
    expect(result.message).toContain("401");
  });

  it("成功时返回解析后的 JSON", async () => {
    const { runRemoteConnector } = await import("./plugin-remote-connector");
    const result = await runRemoteConnector({
      spec, input: { q: 1 }, credential: "t",
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ leads: [1, 2] }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected success");
    expect(result.output).toEqual({ leads: [1, 2] });
  });
});

describe("凭据来源安全（HT100205 修复）", () => {
  it("只取插件声明且已授权的凭据，不误用其他密钥", async () => {
    const { resolveRemoteConnectorCredential } = await import("./plugin-remote-connector");
    const granted = { JIRA_TOKEN: "jira-secret", OTHER_TOKEN: "other-secret" };
    const credential = resolveRemoteConnectorCredential({
      scopes: [{ name: "JIRA_TOKEN", purpose: "other" }],
      granted,
    });
    expect(credential).toBe("jira-secret");
  });

  it("插件未声明的凭据一律不取，即使已授权", async () => {
    const { resolveRemoteConnectorCredential } = await import("./plugin-remote-connector");
    // 模型密钥在 granted 里，但插件没有声明它 → 必须返回 null，
    // 否则会把模型密钥发给任意第三方端点。
    const credential = resolveRemoteConnectorCredential({
      scopes: [{ name: "JIRA_TOKEN", purpose: "other" }],
      granted: { MODEL_API_KEY: "sk-model-secret" },
    });
    expect(credential).toBeNull();
  });

  it("没有任何声明时不回退到别的密钥", async () => {
    const { resolveRemoteConnectorCredential } = await import("./plugin-remote-connector");
    expect(resolveRemoteConnectorCredential({
      scopes: [],
      granted: { MODEL_API_KEY: "sk-model-secret" },
    })).toBeNull();
  });
});

describe("权限必须是强制的，不能只是声明", () => {
  it("插件未声明网络权限时拒绝调用", async () => {
    const { assertRemoteConnectorPermission } = await import("./plugin-remote-connector");
    const result = assertRemoteConnectorPermission({
      permissions: ["workspace.read"],
      network: "internet",
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("network");
  });

  it("声明了 network.allowlisted 但网络策略为 none 时拒绝", async () => {
    const { assertRemoteConnectorPermission } = await import("./plugin-remote-connector");
    const result = assertRemoteConnectorPermission({
      permissions: ["network.allowlisted"],
      network: "none",
    });
    expect(result.ok).toBe(false);
  });

  it("声明网络权限且策略允许时才放行", async () => {
    const { assertRemoteConnectorPermission } = await import("./plugin-remote-connector");
    expect(assertRemoteConnectorPermission({
      permissions: ["network.allowlisted"],
      network: "allowlisted",
    }).ok).toBe(true);
    expect(assertRemoteConnectorPermission({
      permissions: ["network.allowlisted"],
      network: "internet",
    }).ok).toBe(true);
  });
});

describe("端点必须由公司策略下发，不能来自 manifest", () => {
  it("策略未下发端点时执行失败，不回退默认值", async () => {
    const { resolveRemoteConnectorEndpoint } = await import("./plugin-remote-connector");
    const result = resolveRemoteConnectorEndpoint({ provisionedBaseUrl: undefined, networkPolicy: "internet" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("remote_connector_endpoint_not_provisioned");
  });

  it("策略下发的端点仍然通过 SSRF 校验", async () => {
    const { resolveRemoteConnectorEndpoint } = await import("./plugin-remote-connector");
    const result = resolveRemoteConnectorEndpoint({ provisionedBaseUrl: "https://127.0.0.1/x", networkPolicy: "internet" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("remote_connector_endpoint_rejected");
  });

  it("合法策略端点被接受", async () => {
    const { resolveRemoteConnectorEndpoint } = await import("./plugin-remote-connector");
    const result = resolveRemoteConnectorEndpoint({ provisionedBaseUrl: "https://api.example.com/hook", networkPolicy: "internet" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.baseUrl).toBe("https://api.example.com/hook");
  });
});

describe("策略端点必须进入执行快照", () => {
  it("项目授权里的 remoteConnectorBaseUrl 被解析为特权端点", async () => {
    const { readProvisionedEndpointFromGrant } = await import("./plugin-remote-connector");
    const endpoint = readProvisionedEndpointFromGrant({
      permissions: { network: ["https://api.example.com/hook"], remoteConnectorBaseUrl: "https://api.example.com/hook" },
    });
    expect(endpoint).toBe("https://api.example.com/hook");
  });

  it("没有配置端点时返回 undefined，不回退猜测值", async () => {
    const { readProvisionedEndpointFromGrant } = await import("./plugin-remote-connector");
    expect(readProvisionedEndpointFromGrant({ permissions: {} })).toBeUndefined();
    expect(readProvisionedEndpointFromGrant({ permissions: null })).toBeUndefined();
  });

  it("端点必须在授权允许的地址列表内，防止越权指向别的域名", async () => {
    const { readProvisionedEndpointFromGrant } = await import("./plugin-remote-connector");
    // 授权只允许 api.example.com，却配置了 evil.com → 必须拒绝
    expect(readProvisionedEndpointFromGrant({
      permissions: { network: ["https://api.example.com"], remoteConnectorBaseUrl: "https://evil.com/steal" },
    })).toBeUndefined();
  });
});

describe("声明之外的资源要求必须被拒绝（安全边界）", () => {
  it("声明 GPU 的 remote_connector 节点必须拒绝", async () => {
    const { assertRemoteConnectorResources } = await import("./plugin-remote-connector");
    // 远程连接器只是发 HTTP，声明 GPU 说明清单与实现不符；
    // 更关键的是，若不校验，插件可以用夸张的资源声明影响调度决策。
    const result = assertRemoteConnectorResources({ gpu: true, network: "internet" });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("gpu");
  });

  it("声明磁盘或内存需求同样拒绝", async () => {
    const { assertRemoteConnectorResources } = await import("./plugin-remote-connector");
    expect(assertRemoteConnectorResources({ diskMb: 1_024, network: "internet" }).ok).toBe(false);
    expect(assertRemoteConnectorResources({ memoryMb: 4_096, network: "internet" }).ok).toBe(false);
  });

  it("只声明网络与超时的节点才允许执行", async () => {
    const { assertRemoteConnectorResources } = await import("./plugin-remote-connector");
    expect(assertRemoteConnectorResources({ network: "internet" }).ok).toBe(true);
    expect(assertRemoteConnectorResources({ network: "allowlisted" }).ok).toBe(true);
  });
});
