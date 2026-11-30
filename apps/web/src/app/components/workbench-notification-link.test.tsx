// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkbenchNotificationLink } from "./workbench-notification-link";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("coalesces visible events, aborts on unmount and does not share pending data with a new mount", async () => {
  const resolvers: Array<(value: unknown) => void> = [];
  const fetcher = vi.fn().mockImplementation(() => new Promise((resolve) => resolvers.push(resolve)));
  vi.stubGlobal("fetch", fetcher);
  const first = render(<WorkbenchNotificationLink initialUnreadCount={2} />);
  fireEvent.focus(window);
  fireEvent(document, new Event("visibilitychange"));
  expect(fetcher).toHaveBeenCalledTimes(1);
  const signal = fetcher.mock.calls[0]![1].signal as AbortSignal;
  first.unmount();
  expect(signal.aborted).toBe(true);
  render(<WorkbenchNotificationLink initialUnreadCount={4} />);
  expect(fetcher).toHaveBeenCalledTimes(2);
  await act(async () => resolvers[0]!({ ok: true, json: async () => ({ ok: true, summary: { unreadCount: 99 } }) }));
  expect(screen.getByRole("link", { name: "站内信" }).textContent).toBe("4");
  await act(async () => resolvers[1]!({ ok: true, json: async () => ({ ok: true, summary: { unreadCount: 6 } }) }));
  await waitFor(() => expect(screen.getByRole("link", { name: "站内信" }).textContent).toBe("6"));
});

it("keeps the server count on 401 and retries on the next visible event", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce({ ok: false, status: 401 }).mockResolvedValue({
    ok: true, json: async () => ({ ok: true, summary: { unreadCount: 3 } }),
  });
  vi.stubGlobal("fetch", fetcher);
  render(<WorkbenchNotificationLink initialUnreadCount={1} />);
  await act(async () => {});
  expect(screen.getByRole("link", { name: "站内信" }).textContent).toBe("1");
  fireEvent.focus(window);
  await waitFor(() => expect(screen.getByRole("link", { name: "站内信" }).textContent).toBe("3"));
  expect(fetcher.mock.calls[1]![1]).toMatchObject({ cache: "no-store", credentials: "same-origin" });
});
