import { describe, expect, it, vi } from "vitest";

import { probeModelSite } from "./site-probe";

const base = {
  endpoint: "https://provider.internal/v1/",
  protocol: "openai_responses" as const,
  apiKey: "fixture-upstream-key",
  model: "gpt-5.2",
  timeoutMs: 5_000,
  now: () => Date.parse("2026-11-02T08:00:00.042Z"),
};

describe("model site probe", () => {
  it.each([
    [200, "healthy", null],
    [401, "authentication_failed", "upstream_http_401"],
    [403, "authentication_failed", "upstream_http_403"],
    [404, "model_not_found", "upstream_http_404"],
    [429, "rate_limited", "upstream_http_429"],
    [500, "unknown", "upstream_http_500"],
  ] as const)("classifies HTTP %i as %s without generating content", async (status, outcome, errorCode) => {
    const fetch = vi.fn(async () => new Response(null, { status }));
    const result = await probeModelSite({ ...base, fetch });

    expect(result).toMatchObject({ outcome, httpStatus: status, errorCode });
    expect(fetch).toHaveBeenCalledWith(new URL("https://provider.internal/v1/models"), expect.objectContaining({
      method: "GET",
      headers: expect.objectContaining({ authorization: "Bearer fixture-upstream-key" }),
    }));
  });

  it("uses Anthropic authentication headers without changing the endpoint contract", async () => {
    const fetch = vi.fn(async () => Response.json({ data: [] }));
    await probeModelSite({ ...base, protocol: "anthropic_messages", fetch });
    expect(fetch).toHaveBeenCalledWith(new URL("https://provider.internal/v1/models"), expect.objectContaining({
      headers: expect.objectContaining({ "x-api-key": "fixture-upstream-key" }),
    }));
  });

  it("reports network failures without returning the upstream secret", async () => {
    const fetch = vi.fn(async () => { throw new TypeError("socket closed"); });
    const result = await probeModelSite({ ...base, fetch });
    expect(result).toMatchObject({ outcome: "unreachable", httpStatus: null, errorCode: "upstream_unreachable" });
    expect(JSON.stringify(result)).not.toContain("fixture-upstream-key");
  });
});
