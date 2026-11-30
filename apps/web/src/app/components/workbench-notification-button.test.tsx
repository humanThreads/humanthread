// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkbenchNotificationButton } from "./workbench-notification-button";

function mockSummary(unreadCount: number) {
  return vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ ok: true, summary: { unreadCount } }),
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("WorkbenchNotificationButton", () => {
  it("shares mount, focus and visibility refresh until the response body settles", async () => {
    let resolveBody!: (value: unknown) => void;
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      json: () => new Promise((resolve) => { resolveBody = resolve; }),
    });
    vi.stubGlobal("fetch", fetcher);
    render(<WorkbenchNotificationButton initialUnreadCount={2} />);
    await waitFor(() => expect(resolveBody).toBeTypeOf("function"));
    fireEvent.focus(window);
    fireEvent(document, new Event("visibilitychange"));
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => resolveBody({ ok: true, summary: { unreadCount: 7 } }));
    expect(screen.getByRole("link", { name: "通知中心，7 条未读" })).toBeTruthy();
    fireEvent.focus(window);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("retries after failure and does not reuse a settled response", async () => {
    const fetcher = vi.fn().mockRejectedValueOnce(new Error("offline")).mockImplementation(mockSummary(8));
    vi.stubGlobal("fetch", fetcher);
    render(<WorkbenchNotificationButton initialUnreadCount={3} />);
    await act(async () => {});
    fireEvent.focus(window);
    await waitFor(() => expect(screen.getByRole("link", { name: "通知中心，8 条未读" })).toBeTruthy());
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("ignores the old request when server props change and starts a new request", async () => {
    let resolveOld!: (value: unknown) => void;
    const fetcher = vi.fn().mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockImplementation(mockSummary(9));
    vi.stubGlobal("fetch", fetcher);
    const view = render(<WorkbenchNotificationButton initialUnreadCount={1} />);
    view.rerender(<WorkbenchNotificationButton initialUnreadCount={4} />);
    await waitFor(() => expect(screen.getByRole("link", { name: "通知中心，9 条未读" })).toBeTruthy());
    await act(async () => resolveOld({ ok: true, json: async () => ({ ok: true, summary: { unreadCount: 99 } }) }));
    expect(screen.getByRole("link", { name: "通知中心，9 条未读" })).toBeTruthy();
  });

  it("renders the server-provided count before the summary refresh resolves", () => {
    vi.stubGlobal("fetch", mockSummary(1));
    render(<WorkbenchNotificationButton initialUnreadCount={4} />);

    const link = screen.getByRole("link", { name: "通知中心，4 条未读" });
    expect(link.getAttribute("data-notification-count")).toBe("4");
    expect(link.textContent).toBe("4");
  });

  it("replaces a stale server count with the shared feed summary", async () => {
    // /dashboard only knows about its own task timeline, so its server-rendered
    // count can differ from the notifications page. The summary API is the one
    // source both agree on.
    vi.stubGlobal("fetch", mockSummary(5));

    const { container } = render(<WorkbenchNotificationButton initialUnreadCount={1} />);

    await waitFor(() => {
      expect(container.querySelector("[data-notification-count='5']")).toBeTruthy();
    });
    expect(screen.getByRole("link", { name: "通知中心，5 条未读" })).toBeTruthy();
  });

  it("hides the badge at zero and caps large counts", async () => {
    vi.stubGlobal("fetch", mockSummary(0));
    const { container, unmount } = render(<WorkbenchNotificationButton initialUnreadCount={3} />);

    await waitFor(() => {
      expect(container.querySelector(".dashboard-notification-badge")).toBeNull();
    });
    expect(screen.getByRole("link", { name: "通知中心" }).getAttribute("data-notification-count")).toBe("0");
    expect(container.querySelector(".dashboard-notification-button")).toBeTruthy();
    unmount();

    vi.stubGlobal("fetch", mockSummary(1250));
    const capped = render(<WorkbenchNotificationButton initialUnreadCount={0} />);
    await waitFor(() => {
      expect(capped.container.querySelector(".dashboard-notification-badge")?.textContent).toBe("99+");
    });
  });
});
