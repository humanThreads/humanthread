import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  identity: vi.fn(),
  legacy: vi.fn(() => { throw new Error("legacy_session_must_not_run"); }),
  filters: vi.fn(),
  stop: new Error("identity_consumed_by_page"),
}));
vi.mock("../../lib/workbench/workbench-route-auth", () => ({
  requireWorkbenchIdentity: mocks.identity,
  requireWorkbenchSession: mocks.legacy,
}));
vi.mock("../../lib/workbench/workbench-companies", () => ({
  getWorkbenchCompanyFilters: mocks.filters,
}));
vi.mock("../../lib/workbench/workbench-settings-context", () => ({
  getWorkbenchSettingsContext: vi.fn().mockResolvedValue({ isSiteAdmin: false }),
  getWorkbenchCompanySettingsDetails: vi.fn(),
}));
import Page from "./page";

it("uses only authenticated user/team identity before loading page data", async () => {
  mocks.identity.mockResolvedValue({
    session: {
      context: { userId: "identity_user", teamId: "identity_team" },
      loginEmail: "identity@example.test",
    },
    cookieStore: { get: vi.fn() },
  });
  mocks.filters.mockRejectedValue(mocks.stop);
  await expect(Page({ searchParams: Promise.resolve({}) })).rejects.toBe(mocks.stop);
  expect(mocks.identity).toHaveBeenCalledWith("/templates");
  expect(mocks.legacy).not.toHaveBeenCalled();
  expect(mocks.filters).toHaveBeenCalledWith({ userId: "identity_user" });
});
