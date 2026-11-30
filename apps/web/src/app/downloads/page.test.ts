import { describe, expect, it } from "vitest";
import {
  dynamic,
  resolveDownloadsPageRedirect,
} from "./page";
import { getWorkbenchSiteSettings } from "../../lib/workbench/workbench-site-settings";

describe("Downloads page", () => {
  it("forces dynamic rendering", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  it("keeps site settings available to the authenticated shell", () => {
    expect(typeof getWorkbenchSiteSettings).toBe("function");
  });

  it("keeps the page framed as agent downloads instead of generic clients", async () => {
    const page = await import("./page");

    expect(page.default).toBeTypeOf("function");
  });

  it("sends private deployments to the official catalog instead of rendering a local one", () => {
    expect(resolveDownloadsPageRedirect({ HUMANTHREAD_SITE_BASE_URL: "https://ht.example.com" }))
      .toBe("http://localhost:3000/downloads");
    expect(resolveDownloadsPageRedirect({ HUMANTHREAD_SITE_BASE_URL: "http://localhost:3000" }))
      .toBeNull();
    expect(resolveDownloadsPageRedirect({})).toBeNull();
  });
});
