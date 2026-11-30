// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MilestoneChatPanel } from "./milestone-chat-panel";

const view = {
  roomId: "a".repeat(32),
  unreadCount: 1,
  notifications: [],
  cursor: 1,
  messages: [{ id: "b".repeat(32), roomId: "a".repeat(32), sequence: 1, clientMessageId: "c1", authorUserId: "成员", body: "依赖已确认", quotedMessageIds: [], mentionedUserIds: [], attachmentIds: [], linkedRoomIds: [], createdAt: "2026-11-22T08:00:00.000Z" }],
};
beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("MilestoneChatPanel", () => {
  it("加载里程碑消息并可发送", async () => {
    const user = userEvent.setup();
    const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => new Response(JSON.stringify(init?.method === "POST"
      ? { ok: true, result: { messageId: "d".repeat(32), sequence: 2 } }
      : { ok: true, view })));
    vi.stubGlobal("fetch", fetcher);
    render(<MilestoneChatPanel milestoneId="milestone_1" />);
    expect(await screen.findByText("依赖已确认")).toBeTruthy();
    await user.type(screen.getByLabelText("里程碑消息"), "新进展");
    await user.click(screen.getByRole("button", { name: "发送里程碑消息" }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(String(fetcher.mock.calls[1]![0])).toContain("/api/milestones/milestone_1/chat");
  });
});
