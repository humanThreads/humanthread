// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkAllNotificationsReadButton } from "./mark-all-notifications-read-button";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

afterEach(() => {
  cleanup();
  refresh.mockReset();
  vi.unstubAllGlobals();
});

describe("MarkAllNotificationsReadButton", () => {
  it("posts to the read-all endpoint and refreshes the server data", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, result: { markedWorkbench: 3, markedLoops: 2 } }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();

    render(<MarkAllNotificationsReadButton unreadCount={5} />);
    await user.click(screen.getByRole("button", { name: "全部标为已读，共 5 条未读" }));

    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith("/api/notifications/read-all", expect.objectContaining({ method: "POST" }));
    // The live region sits outside the button so its text stays clean.
    expect(screen.getByRole("button", { name: "全部标为已读，共 5 条未读" }).textContent).not.toContain("已全部标为已读");
  });

  it("is disabled when there is nothing unread", () => {
    render(<MarkAllNotificationsReadButton unreadCount={0} />);

    const button = screen.getByRole("button", { name: "全部标为已读，当前没有未读" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });

  it("surfaces a failure without refreshing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: false,
      json: async () => ({ ok: false, error: "unauthorized" }),
    }));
    const user = userEvent.setup();

    const { container } = render(<MarkAllNotificationsReadButton unreadCount={2} />);
    await user.click(screen.getByRole("button", { name: "全部标为已读，共 2 条未读" }));

    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain("unauthorized");
    });
    expect(refresh).not.toHaveBeenCalled();
    expect(container.querySelector("button")?.disabled).toBe(false);
  });
});
