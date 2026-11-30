import { z } from "zod";

import {
  ConnectorError,
  findNode,
  type Connector,
  type ConnectorNodeDefinition,
} from "../contract";
import { asString, callUpstream } from "../http";

/**
 * 飞书适配器：发消息、查日程、查审批状态。
 *
 * 凭据形态：一次调用携带 `appId:appSecret`（冒号分隔），适配服务用它换
 * tenant_access_token。这样插件只需要一个凭据作用域，也不用把两个密钥
 * 分别塞进请求头和请求体。
 *
 * 明令不做的事：
 * - 不发文档写入、不读联系人、不下载审批附件（都是更宽的权限面）
 * - 审批只回报状态与节点状态，不回报表单内容（可能含金额、身份证等）
 */

export const FEISHU_DEFAULT_BASE_URL = "https://open.feishu.cn";

const MESSAGE_SEND = "io.humanthread.feishu.message.send@1";
const CALENDAR_EVENTS = "io.humanthread.feishu.calendar.events@1";
const APPROVAL_STATUS = "io.humanthread.feishu.approval.status@1";

export const FEISHU_NODES: ReadonlyArray<ConnectorNodeDefinition> = [
  { nodeType: MESSAGE_SEND, upstreamHosts: ["open.feishu.cn"], timeoutMs: 20_000 },
  { nodeType: CALENDAR_EVENTS, upstreamHosts: ["open.feishu.cn"], timeoutMs: 20_000 },
  { nodeType: APPROVAL_STATUS, upstreamHosts: ["open.feishu.cn"], timeoutMs: 20_000 },
];

const messageSendInput = z.object({
  receiveId: z.string().trim().min(1).max(200),
  receiveIdType: z.enum(["chat_id", "open_id", "user_id", "union_id", "email"]),
  text: z.string().trim().min(1).max(4_000),
}).strict();

const calendarEventsInput = z.object({
  calendarId: z.string().trim().min(1).max(200),
  /** 秒级时间戳字符串，飞书接口只接受这种形态。 */
  startTimestamp: z.string().regex(/^\d{1,12}$/u, "startTimestamp must be a second-precision timestamp"),
  endTimestamp: z.string().regex(/^\d{1,12}$/u, "endTimestamp must be a second-precision timestamp"),
  pageSize: z.number().int().min(1).max(100).optional(),
}).strict();

const approvalStatusInput = z.object({
  instanceCode: z.string().trim().min(1).max(200),
}).strict();

function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ConnectorError("connector_input_invalid", parsed.error.issues[0]?.message ?? "invalid input");
  }
  return parsed.data;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function epochMillis(value: unknown): number | null {
  const text = typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
  if (!/^\d+$/u.test(text)) return null;
  const parsed = Number(text);
  // 飞书 start_time/end_time 是毫秒，0 表示「尚未结束」。
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export interface FeishuConnector extends Connector {
  readonly id: "feishu";
  readonly baseUrl: string;
}

export function createFeishuConnector(options: { baseUrl?: string } = {}): FeishuConnector {
  const baseUrl = (options.baseUrl ?? FEISHU_DEFAULT_BASE_URL).replace(/\/+$/u, "");

  /**
   * 换 tenant_access_token。
   *
   * 凭据缺失时绝不发请求：空 app_id 打上游只会换来一个更难排查的 400。
   * app_secret 只放请求体，绝不拼进 URL（URL 会进日志和历史）。
   */
  const tenantToken = async (
    credential: string,
    context: Pick<Parameters<typeof callUpstream>[1], "fetchImpl" | "timeoutMs">,
  ): Promise<string> => {
    const separator = credential.indexOf(":");
    if (separator <= 0 || separator === credential.length - 1) {
      throw new ConnectorError(
        "connector_credential_forbidden",
        "feishu credential must be formatted as appId:appSecret",
      );
    }
    const appId = credential.slice(0, separator);
    const appSecret = credential.slice(separator + 1);
    const body = record(await callUpstream<unknown>({
      method: "POST",
      url: `${baseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
      body: { app_id: appId, app_secret: appSecret },
    }, context as Parameters<typeof callUpstream>[1])) ?? {};
    const code = body.code;
    if (code !== 0 && code !== undefined) {
      throw new ConnectorError("connector_credential_forbidden", "feishu rejected the app credential");
    }
    const token = asString(body.tenant_access_token);
    if (!token) throw new ConnectorError("connector_response_invalid", "feishu did not return a tenant access token");
    return token;
  };

  /** 飞书业务码非 0 也算失败：HTTP 200 + code!=0 是它的常规错误通道。 */
  const unwrap = (body: unknown): Record<string, unknown> => {
    const root = record(body) ?? {};
    const code = root.code;
    if (code !== undefined && code !== 0) {
      throw new ConnectorError("connector_upstream_error", "feishu rejected the request");
    }
    return record(root.data) ?? {};
  };

  return {
    id: "feishu",
    baseUrl,
    nodes: FEISHU_NODES,
    async handle(nodeType, input, context) {
      findNode(this, nodeType);
      switch (nodeType) {
        case MESSAGE_SEND: {
          const parsed = parseInput(messageSendInput, input);
          const token = await tenantToken(context.credential, context);
          const data = unwrap(await callUpstream<unknown>({
            method: "POST",
            url: `${baseUrl}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(parsed.receiveIdType)}`,
            headers: { authorization: `Bearer ${token}` },
            body: {
              receive_id: parsed.receiveId,
              msg_type: "text",
              content: JSON.stringify({ text: parsed.text }),
            },
          }, context));
          return {
            messageId: asString(data.message_id) ?? "",
            chatId: asString(data.chat_id) ?? null,
          };
        }
        case CALENDAR_EVENTS: {
          const parsed = parseInput(calendarEventsInput, input);
          const token = await tenantToken(context.credential, context);
          const params = new URLSearchParams({
            start_time: parsed.startTimestamp,
            end_time: parsed.endTimestamp,
            page_size: String(parsed.pageSize ?? 50),
          });
          const data = unwrap(await callUpstream<unknown>({
            method: "GET",
            url: `${baseUrl}/open-apis/calendar/v4/calendars/${encodeURIComponent(parsed.calendarId)}/events?${params.toString()}`,
            headers: { authorization: `Bearer ${token}` },
          }, context));
          const items = Array.isArray(data.items) ? data.items : [];
          return {
            events: items.map((item) => {
              const row = record(item) ?? {};
              const start = record(row.start_time) ?? {};
              const end = record(row.end_time) ?? {};
              const startSeconds = Number(asString(start.timestamp) ?? "0");
              const endSeconds = Number(asString(end.timestamp) ?? "0");
              return {
                eventId: asString(row.event_id) ?? "",
                summary: asString(row.summary) ?? "",
                startAt: startSeconds > 0 ? new Date(startSeconds * 1000).toISOString() : null,
                endAt: endSeconds > 0 ? new Date(endSeconds * 1000).toISOString() : null,
                timezone: asString(start.timezone) ?? null,
                status: asString(row.status) ?? "unknown",
                recurrence: asString(row.recurrence) ?? null,
              };
            }),
          };
        }
        case APPROVAL_STATUS: {
          const parsed = parseInput(approvalStatusInput, input);
          const token = await tenantToken(context.credential, context);
          const data = unwrap(await callUpstream<unknown>({
            method: "GET",
            url: `${baseUrl}/open-apis/approval/v4/instances/${encodeURIComponent(parsed.instanceCode)}`,
            headers: { authorization: `Bearer ${token}` },
          }, context));
          const timeline = Array.isArray(data.timeline) ? data.timeline : [];
          const started = epochMillis(data.start_time);
          const ended = epochMillis(data.end_time);
          // 只保留节点类型与状态：表单与审批意见不进入插件可见范围。
          return {
            instanceCode: parsed.instanceCode,
            approvalCode: asString(data.approval_code) ?? "",
            status: asString(data.status) ?? "unknown",
            startedAt: started === null ? null : new Date(started).toISOString(),
            endedAt: ended === null ? null : new Date(ended).toISOString(),
            nodeStatuses: timeline.map((item) => {
              const row = record(item) ?? {};
              return {
                type: asString(row.type) ?? "unknown",
                status: asString(row.status) ?? "unknown",
              };
            }),
          };
        }
        default:
          throw new ConnectorError("connector_node_unknown", "this connector does not provide the requested node type");
      }
    },
  };
}

export const feishuConnector = createFeishuConnector();
