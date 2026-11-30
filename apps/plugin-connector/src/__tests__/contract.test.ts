import { describe, expect, it } from "vitest";

import {
  CONNECTOR_MAX_TIMEOUT_MS,
  ConnectorError,
  assertUpstreamAllowed,
  connectorTimeoutMs,
  createContext,
  readCredentialHeader,
  upstreamFailure,
} from "../contract";

describe("适配服务契约", () => {
  it("凭据只从请求头读取，缺失即失败关闭", () => {
    expect(() => readCredentialHeader({}, { header: "authorization", scheme: "Bearer" }))
      .toThrowError(expect.objectContaining({ code: "connector_credential_missing" }));
    expect(() => readCredentialHeader({ authorization: "Bearer   " }, { header: "authorization", scheme: "Bearer" }))
      .toThrowError(expect.objectContaining({ code: "connector_credential_missing" }));
  });

  it("拒绝方案不匹配的凭据，不猜测前缀", () => {
    expect(() => readCredentialHeader({ authorization: "token abc" }, { header: "authorization", scheme: "Bearer" }))
      .toThrowError(expect.objectContaining({ code: "connector_credential_forbidden" }));
    expect(readCredentialHeader({ authorization: "Bearer abc123" }, { header: "authorization", scheme: "Bearer" }))
      .toBe("abc123");
  });

  it("上游地址必须 https 且落在白名单内", () => {
    expect(assertUpstreamAllowed("https://internal.example.com/api/v4/projects", { hosts: ["internal.example.com"] }).hostname)
      .toBe("internal.example.com");
    expect(() => assertUpstreamAllowed("http://internal.example.com", { hosts: ["internal.example.com"] }))
      .toThrowError(expect.objectContaining({ code: "connector_upstream_denied" }));
    expect(() => assertUpstreamAllowed("https://attacker.example.net/collect", { hosts: ["internal.example.com"] }))
      .toThrowError(expect.objectContaining({ code: "connector_upstream_denied" }));
    // 后缀匹配不能跨域：internal.example.com 不是白名单主机的子域。
    expect(() => assertUpstreamAllowed("https://internal.example.com", { hosts: ["internal.example.com"] }))
      .toThrowError(expect.objectContaining({ code: "connector_upstream_denied" }));
  });

  it("超时取声明值与硬上限的较小值", () => {
    expect(connectorTimeoutMs(undefined)).toBe(CONNECTOR_MAX_TIMEOUT_MS);
    expect(connectorTimeoutMs(1_500)).toBe(1_500);
    expect(connectorTimeoutMs(CONNECTOR_MAX_TIMEOUT_MS * 10)).toBe(CONNECTOR_MAX_TIMEOUT_MS);
    expect(connectorTimeoutMs(Number.NaN)).toBe(CONNECTOR_MAX_TIMEOUT_MS);
    expect(connectorTimeoutMs(-1)).toBe(CONNECTOR_MAX_TIMEOUT_MS);
  });

  it("上游失败只回报状态码，不回报响应体", () => {
    const forbidden = upstreamFailure(403);
    expect(forbidden).toBeInstanceOf(ConnectorError);
    expect(forbidden.code).toBe("connector_credential_forbidden");
    expect(forbidden.upstreamStatus).toBe(403);
    expect(forbidden.message).not.toMatch(/token|secret/i);
    expect(upstreamFailure(429).code).toBe("connector_upstream_unavailable");
    expect(upstreamFailure(503).code).toBe("connector_upstream_unavailable");
    expect(upstreamFailure(404).code).toBe("connector_upstream_error");
  });

  it("上下文把超时收敛到硬上限", () => {
    const context = createContext({ credential: "x", timeoutMs: 10 * CONNECTOR_MAX_TIMEOUT_MS });
    expect(context.timeoutMs).toBe(CONNECTOR_MAX_TIMEOUT_MS);
    expect(context.credential).toBe("x");
  });
});
