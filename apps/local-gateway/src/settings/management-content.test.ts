import { describe, expect, it } from "vitest";

import { isHtmlNavigation, prefersManagementJson } from "./management-content";

describe("prefersManagementJson", () => {
  it("keeps browser navigation on the HTML console", () => {
    expect(prefersManagementJson({ accept: "text/html,application/xhtml+xml", format: null })).toBe(false);
    expect(prefersManagementJson({ accept: "*/*", format: null })).toBe(false);
    expect(prefersManagementJson({ accept: null, format: null })).toBe(false);
  });

  it("routes explicit JSON clients to the data API", () => {
    expect(prefersManagementJson({ accept: "application/json", format: null })).toBe(true);
    expect(prefersManagementJson({ accept: "application/json, text/plain, */*", format: null })).toBe(true);
    expect(prefersManagementJson({ accept: "text/html", format: "json" })).toBe(true);
  });
});

describe("isHtmlNavigation", () => {
  it("distinguishes browser navigation from JSON/default clients", () => {
    expect(isHtmlNavigation("text/html,application/xhtml+xml")).toBe(true);
    expect(isHtmlNavigation("application/json")).toBe(false);
    expect(isHtmlNavigation("*/*")).toBe(false);
    expect(isHtmlNavigation(null)).toBe(false);
  });
});
