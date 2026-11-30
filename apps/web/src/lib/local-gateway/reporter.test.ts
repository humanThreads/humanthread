import { describe, expect, it, vi } from "vitest";

import { reportGatewayBatch } from "./reporter";

describe("gateway report batches", () => {
  it("summarizes duplicates and tenant conflicts without echoing payloads", async () => {
    const apply = vi.fn()
      .mockResolvedValueOnce({ applied: true, duplicate: false })
      .mockResolvedValueOnce({ applied: false, duplicate: true })
      .mockResolvedValueOnce({ applied: false, duplicate: false, code: "gateway_company_mismatch" });

    const result = await reportGatewayBatch({
      events: [
        { id: "event-1", payload: { note: "fixture" } },
        { id: "event-2", payload: { note: "fixture" } },
        { id: "event-3", payload: { note: "fixture" } },
      ],
      apply,
    });

    expect(result).toEqual({
      accepted: 1,
      duplicates: 1,
      rejected: [{ index: 2, code: "gateway_company_mismatch" }],
    });
    expect(JSON.stringify(result)).not.toContain("fixture");
  });
});
