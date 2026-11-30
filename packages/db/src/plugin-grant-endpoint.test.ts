import { describe, expect, it } from "vitest";
import { mergeProjectGrantPermissions } from "./plugin-installations";

describe("项目授权可配置 remote_connector 端点", () => {
  it("授权时可追加 remoteConnectorBaseUrl 与 network 白名单", () => {
    const merged = mergeProjectGrantPermissions({
      packagePermissions: { capabilities: ["read"] },
      requested: { remoteConnectorBaseUrl: "https://api.example.com/hook", network: ["https://api.example.com"] },
    });
    expect(merged.remoteConnectorBaseUrl).toBe("https://api.example.com/hook");
    expect(merged.network).toEqual(["https://api.example.com"]);
    // 包自身权限必须保留
    expect(merged.capabilities).toEqual(["read"]);
  });

  it("不传请求配置时保持原样", () => {
    const merged = mergeProjectGrantPermissions({ packagePermissions: { capabilities: ["read"] }, requested: undefined });
    expect(merged).toEqual({ capabilities: ["read"] });
  });

  it("端点不在白名单内时拒绝写入", () => {
    expect(() => mergeProjectGrantPermissions({
      packagePermissions: {},
      requested: { remoteConnectorBaseUrl: "https://evil.com/x", network: ["https://api.example.com"] },
    })).toThrow(/allowlist|白名单|network/u);
  });

  it("没有 network 白名单却给了端点时拒绝", () => {
    expect(() => mergeProjectGrantPermissions({
      packagePermissions: {},
      requested: { remoteConnectorBaseUrl: "https://api.example.com/x" },
    })).toThrow(/network|白名单/u);
  });
});

describe("写入与读取口径必须一致", () => {
  it("合并写入的端点能被读取函数原样读出", async () => {
    const { mergeProjectGrantPermissions, readGrantedRemoteConnectorEndpoint } = await import("./plugin-installations");
    const merged = mergeProjectGrantPermissions({
      packagePermissions: {},
      requested: { remoteConnectorBaseUrl: "https://api.example.com/hook", network: ["https://api.example.com"] },
    });
    // 授权时写入什么，执行期就必须读到什么，不能出现「配置了却用不了」。
    expect(readGrantedRemoteConnectorEndpoint(merged)).toBe("https://api.example.com/hook");
  });
});
