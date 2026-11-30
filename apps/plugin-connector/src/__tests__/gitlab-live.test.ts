import { describe, expect, it } from "vitest";

import { createContext } from "../contract";
import { createGitLabConnector } from "../connectors/gitlab";

/**
 * 内网 GitLab 真实网络冒烟。
 *
 * 现状（2026-11-30 实测）：internal.example.com 的 TLS 证书已于
 * 2026-11-29 23:59:59 GMT 过期，标准校验会失败。因此这里显式使用
 * 一个「不校验证书」的 Agent，仅用于验证**适配器构造的请求能否被 GitLab 接受**；
 * 这个 Agent 只存在于冒烟测试，生产代码路径仍走标准 fetch。
 *
 * 证书过期本身是运维事实，必须记录在验收文档里，不能用关闭校验掩盖。
 */
async function withInsecureTls<T>(task: () => Promise<T>): Promise<T> {
  const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  try {
    return await task();
  } finally {
    if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
  }
}

async function reachable(): Promise<boolean> {
  return withInsecureTls(async () => {
    try {
      const response = await fetch("https://internal.example.com/api/v4/version", { signal: AbortSignal.timeout(8_000) });
      return response.status < 500;
    } catch {
      return false;
    }
  });
}

const online = await reachable();

describe.skipIf(!online)("GitLab 适配器真实网络冒烟（内网）", () => {
  it("无效令牌调用项目查询：GitLab 返回 401，适配器报凭据被拒", async () => {
    await withInsecureTls(async () => {
      const connector = createGitLabConnector({ baseUrl: "https://internal.example.com" });
      await expect(connector.handle(
        "io.humanthread.gitlab.project.list@1",
        { search: "humanthread", limit: 1 },
        createContext({ credential: "invalid-probe-token", fetchImpl: fetch, timeoutMs: 15_000 }),
      )).rejects.toMatchObject({ code: "connector_credential_forbidden", upstreamStatus: 401 });
    });
  }, 40_000);

  it("适配器不接受非白名单主机，即便调用方想改基址", async () => {
    const connector = createGitLabConnector({ baseUrl: "https://internal.example.com" });
    // 基址在装配期固定：节点声明里的 upstreamHosts 与实际请求必须同源。
    expect(connector.baseUrl).toBe("https://internal.example.com");
    expect(connector.nodes.every((node) => node.upstreamHosts.includes("internal.example.com"))).toBe(true);
  });
});

describe("GitLab 内网可达性记录", () => {
  it("记录内网 GitLab 当前是否可达", () => {
    expect(online, "本机当前无法访问内网 GitLab，GitLab 真机验证标记为未验证").toBe(true);
  });
});
