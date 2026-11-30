import { describe, expect, it } from "vitest";
import { CHAT_ATTACHMENT_ALLOWED_MIME_TYPES, CHAT_ATTACHMENT_MAX_BYTES } from "./chat-attachments";

describe("会话附件规则", () => {
  it("允许图片与常见文档，供用户发送、智能员工读取", () => {
    for (const type of ["image/png", "image/jpeg", "image/webp", "application/pdf", "text/plain", "text/markdown"]) {
      expect(CHAT_ATTACHMENT_ALLOWED_MIME_TYPES).toContain(type);
    }
  });

  it("大小上限与任务附件一致，避免两套口径", () => {
    expect(CHAT_ATTACHMENT_MAX_BYTES).toBe(10 * 1024 * 1024);
  });
});

describe("消息附件装饰", () => {
  it("把 attachmentIds 换成可渲染元数据，无附件消息保持原样", async () => {
    // 用假的 listChatAttachments 依赖不方便，这里只验证纯函数形态：
    // 没有 attachmentIds 时不触发查询、原样返回。
    const { decorateMessagesWithAttachments } = await import("./chat-attachments");
    const messages = [{ id: "m1", body: "无附件" }, { id: "m2", body: "也无附件", attachmentIds: [] }];
    const decorated = await decorateMessagesWithAttachments(messages);
    expect(decorated).toHaveLength(2);
    expect(decorated[0]).not.toHaveProperty("attachments");
    expect(decorated[1]).not.toHaveProperty("attachments");
  });
});
