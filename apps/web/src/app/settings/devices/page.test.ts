import { describe, expect, it, vi } from "vitest";
import { dynamic } from "./page";

vi.mock("next/navigation", () => ({
  redirect: vi.fn(() => { throw new Error("NEXT_REDIRECT"); }),
}));

import DeviceSettingsPage from "./page";
import { redirect } from "next/navigation";

describe("Device settings page retirement", () => {
  it("keeps dynamic rendering", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  it("redirects old device authorization bookmarks to settings overview", async () => {
    await expect(DeviceSettingsPage()).rejects.toThrow("NEXT_REDIRECT");
    expect(redirect).toHaveBeenCalledWith("/settings");
  });
});
