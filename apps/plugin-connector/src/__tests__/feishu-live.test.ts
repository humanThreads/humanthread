import { describe, expect, it } from "vitest";

import { createContext } from "../contract";
import { feishuConnector } from "../connectors/feishu";

/**
 * 真实网络冒烟：飞书开放平台。
 *
 * 目的不是验证业务成功（那需要真实应用凭据），而是验证三件在生产里
 * 最容易出问题的事实：
 * 1. 适配器构造出的 URL 与请求体真的能被飞书接受（不是 400 参数错误）
 * 2. 凭据错误时我们报 `connector_credential_forbidden`，不把上游报文透出去
 * 3. 上游可达（不是 DNS/网络问题被误判成凭据问题）
 *
 * 若运行环境没有外网，本文件整体跳过，并在报告里标记为「未验证」。
 */
const FEISHU_PROBE = "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal";

async function reachable(): Promise<boolean> {
  try {
    const response = await fetch(FEISHU_PROBE, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app_id: "probe", app_secret: "probe" }),
      signal: AbortSignal.timeout(8_000),
    });
    return response.status < 500;
  } catch {
    return false;
  }
}

const online = await reachable();

describe.skipIf(!online)("飞书适配器真实网络冒烟", () => {
  it("用无效应用凭据调用：报凭据被拒，不泄漏上游报文", async () => {
    await expect(feishuConnector.handle(
      "io.humanthread.feishu.message.send@1",
      { receiveId: "oc_probe", receiveIdType: "chat_id", text: "probe" },
      createContext({ credential: "cli_probe_invalid:probe_invalid_secret", fetchImpl: fetch, timeoutMs: 15_000 }),
    )).rejects.toMatchObject({ code: "connector_credential_forbidden" });
  }, 30_000);

  it("凭据格式不合法时在本地拒绝，不发请求", async () => {
    let called = false;
    const spy = (async () => {
      called = true;
      return new Response("{}");
    }) as unknown as typeof fetch;
    await expect(feishuConnector.handle(
      "io.humanthread.feishu.message.send@1",
      { receiveId: "oc_probe", receiveIdType: "chat_id", text: "probe" },
      createContext({ credential: "no-separator", fetchImpl: spy }),
    )).rejects.toMatchObject({ code: "connector_credential_forbidden" });
    expect(called).toBe(false);
  });
});

describe("飞书真实网络状态记录", () => {
  it("记录本次是否具备外网可达性（用于判定验收口径）", () => {
    // 该断言在离网环境会失败，从而让报告明确写「未验证」而不是静默跳过。
    expect(online, "本机当前无法访问 open.feishu.cn，飞书真机验证标记为未验证").toBe(true);
  });
});
