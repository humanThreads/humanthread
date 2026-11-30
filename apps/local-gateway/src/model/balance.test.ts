import { describe, expect, it } from "vitest";

import { readChannelBalance } from "./balance";

describe("channel balance", () => {
  it("returns unknown instead of sufficient when an upstream balance adapter is unavailable", async () => {
    await expect(readChannelBalance({ channelId: "channel-1", read: async () => {
      throw new Error("upstream unavailable");
    } })).resolves.toEqual({ state: "unknown", channelId: "channel-1" });
  });

  it("preserves a trusted numeric balance and rejects malformed adapter output", async () => {
    await expect(readChannelBalance({ channelId: "channel-1", read: async () => ({
      remainingMicroUsd: 50_000,
      measuredAt: "2026-10-28T16:00:00.000Z",
    }) })).resolves.toMatchObject({ state: "known", remainingMicroUsd: 50_000 });
    await expect(readChannelBalance({ channelId: "channel-1", read: async () => ({
      remainingMicroUsd: -1,
      measuredAt: "2026-10-28T16:00:00.000Z",
    }) })).resolves.toEqual({ state: "unknown", channelId: "channel-1" });
  });
});
