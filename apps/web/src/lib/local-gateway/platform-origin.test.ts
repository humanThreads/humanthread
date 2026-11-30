import { describe, expect, it } from "vitest";

import { resolvePlatformOrigin } from "./platform-origin";

describe("resolvePlatformOrigin", () => {
  it("uses forwarded ingress headers ahead of the internal request origin", () => {
    expect(resolvePlatformOrigin(new Request(
      "http://web-service:3000/companies/company_1/workers",
      { headers: {
        "x-forwarded-host": "www.humanthread.cn",
        "x-forwarded-proto": "https",
        host: "web-service:3000",
      } },
    ))).toBe("https://www.humanthread.cn");
  });

  it("keeps a non-default forwarded port and rejects invalid protocols", () => {
    expect(resolvePlatformOrigin(new Request(
      "http://web-service:3000/companies/company_1/workers",
      { headers: {
        "x-forwarded-host": "gateway.internal:8443",
        "x-forwarded-proto": "http",
      } },
    ))).toBe("http://gateway.internal:8443");

    expect(resolvePlatformOrigin(new Request(
      "http://web-service:3000/companies/company_1/workers",
      { headers: {
        "x-forwarded-host": "www.humanthread.cn",
        "x-forwarded-proto": "javascript",
      } },
    ))).toBe("https://www.humanthread.cn");
  });

  it("uses the external forwarded protocol instead of the internal proxy hop", () => {
    expect(resolvePlatformOrigin(new Request(
      "http://web-service:3000/companies/company_1/gateways",
      { headers: {
        "x-forwarded-host": "internal.example.com",
        "x-forwarded-proto": "http, https",
      } },
    ))).toBe("https://internal.example.com");

    expect(resolvePlatformOrigin(new Request(
      "https://web-service:3000/companies/company_1/gateways",
      { headers: {
        "x-forwarded-host": "internal.example.com",
        "x-forwarded-proto": "javascript",
      } },
    ))).toBe("https://internal.example.com");
  });
});
