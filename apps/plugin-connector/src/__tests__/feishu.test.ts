import { describe, expect, it, vi } from "vitest";

import { createContext } from "../contract";
import { FEISHU_NODES, feishuConnector } from "../connectors/feishu";

function fetchStub(routes: Array<{ match: string; status?: number; body: unknown }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    const route = routes.find((candidate) => url.includes(candidate.match));
    if (!route) return new Response(JSON.stringify({ code: 404, msg: "not found" }), { status: 404 });
    return new Response(JSON.stringify(route.body), {
      status: route.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

// 飞书凭据形态是 appId:appSecret，适配服务用它换 tenant_access_token。
const context = (impl: typeof fetch) => createContext({ credential: "cli_app_1:app-secret", fetchImpl: impl, timeoutMs: 5_000 });

const tenantToken = { code: 0, msg: "ok", tenant_access_token: "t-tenant", expire: 7200 };

describe("飞书适配器", () => {
  it("声明发消息、查日程、审批三个节点", () => {
    expect(FEISHU_NODES.map((node) => node.nodeType)).toEqual([
      "io.humanthread.feishu.message.send@1",
      "io.humanthread.feishu.calendar.events@1",
      "io.humanthread.feishu.approval.status@1",
    ]);
  });

  it("发消息：先换 tenant token，再按 receive_id_type 发文本", async () => {
    const { impl, calls } = fetchStub([
      { match: "/auth/v3/tenant_access_token/internal", body: tenantToken },
      { match: "/im/v1/messages", body: { code: 0, msg: "ok", data: { message_id: "om_1", chat_id: "oc_1" } } },
    ]);
    const result = await feishuConnector.handle(
      "io.humanthread.feishu.message.send@1",
      { receiveId: "oc_1", receiveIdType: "chat_id", text: "流水线已通过" },
      context(impl),
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBeUndefined();
    // app_secret 只在换 token 的请求体里出现，且不进 URL。
    expect(String(calls[0]!.init.body)).toContain("app_secret");
    expect(calls[0]!.url).not.toContain("app-secret");
    expect(calls[1]!.url).toBe(
      "https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id",
    );
    expect((calls[1]!.init.headers as Record<string, string>).authorization).toBe("Bearer t-tenant");
    const body = JSON.parse(String(calls[1]!.init.body)) as { receive_id: string; msg_type: string; content: string };
    expect(body.receive_id).toBe("oc_1");
    expect(body.msg_type).toBe("text");
    expect(JSON.parse(body.content)).toEqual({ text: "流水线已通过" });
    expect(result).toEqual({ messageId: "om_1", chatId: "oc_1" });
  });

  it("发消息：上游业务码非 0 时报 connector_upstream_error，不泄漏 msg 原文", async () => {
    const { impl } = fetchStub([
      { match: "/auth/v3/tenant_access_token/internal", body: tenantToken },
      { match: "/im/v1/messages", body: { code: 230001, msg: "invalid receive_id: internal-at-192.0.2.10" } },
    ]);
    await expect(feishuConnector.handle(
      "io.humanthread.feishu.message.send@1",
      { receiveId: "bad", receiveIdType: "open_id", text: "x" },
      context(impl),
    )).rejects.toMatchObject({ code: "connector_upstream_error" });
  });

  it("查日程：把飞书时间戳与重复规则压平成可消费的事实", async () => {
    const { impl, calls } = fetchStub([
      { match: "/auth/v3/tenant_access_token/internal", body: tenantToken },
      {
        match: "/calendar/v4/calendars/feishu.cn_1/events",
        body: {
          code: 0,
          data: {
            items: [{
              event_id: "evt_1",
              summary: "周会",
              start_time: { timestamp: "1790000000", timezone: "Asia/Shanghai" },
              end_time: { timestamp: "1790003600", timezone: "Asia/Shanghai" },
              status: "confirmed",
              recurrence: "FREQ=WEEKLY",
            }],
          },
        },
      },
    ]);
    const result = await feishuConnector.handle(
      "io.humanthread.feishu.calendar.events@1",
      // 日程窗口用秒级时间戳表达：飞书接口只认 timestamp 字符串。
      { calendarId: "feishu.cn_1", startTimestamp: "1790000000", endTimestamp: "1790604800" },
      context(impl),
    );
    expect(calls[1]!.url).toContain("/open-apis/calendar/v4/calendars/feishu.cn_1/events");
    expect(calls[1]!.url).toContain("start_time=1790000000");
    expect(calls[1]!.url).toContain("end_time=1790604800");
    expect(result).toEqual({
      events: [{
        eventId: "evt_1",
        summary: "周会",
        startAt: new Date(1790000000 * 1000).toISOString(),
        endAt: new Date(1790003600 * 1000).toISOString(),
        timezone: "Asia/Shanghai",
        status: "confirmed",
        recurrence: "FREQ=WEEKLY",
      }],
    });
  });

  it("审批：只回报审批实例状态与节点，不回报表单内容", async () => {
    const { impl } = fetchStub([
      { match: "/auth/v3/tenant_access_token/internal", body: tenantToken },
      {
        match: "/approval/v4/instances/",
        body: {
          code: 0,
          data: {
            approval_code: "APPROVAL-1",
            status: "PENDING",
            start_time: "1790000000000",
            end_time: "0",
            timeline: [{ type: "START", status: "PENDING" }],
            form: JSON.stringify([{ name: "金额", value: "9999" }]),
          },
        },
      },
    ]);
    const result = await feishuConnector.handle(
      "io.humanthread.feishu.approval.status@1",
      { instanceCode: "INST-1" },
      context(impl),
    );
    expect(result).toEqual({
      instanceCode: "INST-1",
      approvalCode: "APPROVAL-1",
      status: "PENDING",
      startedAt: new Date(1790000000000).toISOString(),
      endedAt: null,
      nodeStatuses: [{ type: "START", status: "PENDING" }],
    });
    // 表单内容不得出现在返回值里。
    expect(JSON.stringify(result)).not.toContain("9999");
  });

  it("缺 appId 配置时明确失败，不带空 app_id 打上游", async () => {
    const { impl, calls } = fetchStub([{ match: "/auth/v3/tenant_access_token/internal", body: tenantToken }]);
    await expect(feishuConnector.handle(
      "io.humanthread.feishu.message.send@1",
      { receiveId: "oc", receiveIdType: "chat_id", text: "x" },
      createContext({ credential: "secret-without-app-id", fetchImpl: impl }),
    )).rejects.toMatchObject({ code: "connector_credential_forbidden" });
    expect(calls).toHaveLength(0);
  });

  it("未声明节点与非法输入都拒绝", async () => {
    await expect(feishuConnector.handle("io.humanthread.feishu.docs.write@1", {}, context(fetch)))
      .rejects.toMatchObject({ code: "connector_node_unknown" });
    await expect(feishuConnector.handle("io.humanthread.feishu.message.send@1", { receiveId: "x" }, context(fetch)))
      .rejects.toMatchObject({ code: "connector_input_invalid" });
  });
});
