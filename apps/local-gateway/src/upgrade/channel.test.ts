import { describe, expect, it } from "vitest";

import { resolveUpgradeRelease, selectChannelRelease } from "./channel";
import type { GatewayRelease } from "./preflight";

function release(version: string, channel: GatewayRelease["channel"] = "stable"): GatewayRelease {
  return {
    version,
    digest: `sha256:${"a".repeat(64)}`,
    signature: "ed25519:fixture-signature",
    channel,
    schemaVersion: 1,
    contractVersion: 1,
    baseImageDigests: [],
    publishedAt: "2026-11-04T00:00:00.000Z",
  };
}

describe("gateway release channel", () => {
  it("selects the highest version inside the requested channel", () => {
    const releases = [release("1.2.0"), release("1.4.0"), release("2.0.0-rc.1", "canary")];
    expect(selectChannelRelease(releases, "stable")?.version).toBe("1.4.0");
    expect(selectChannelRelease(releases, "canary")?.version).toBe("2.0.0-rc.1");
    expect(selectChannelRelease(releases, "lts")).toBeNull();
  });

  it("skips releases with an invalid digest or signature", () => {
    const broken = { ...release("9.9.9"), digest: "sha256:broken" };
    expect(selectChannelRelease([broken, release("1.4.0")], "stable")?.version).toBe("1.4.0");
  });

  it("reports already-current, missing channel and downgrade cases", () => {
    expect(resolveUpgradeRelease({ currentVersion: "1.4.0", releases: [release("1.4.0")], channel: "stable" }))
      .toMatchObject({ code: "upgrade_already_current" });
    expect(resolveUpgradeRelease({ currentVersion: "1.4.0", releases: [], channel: "stable" }))
      .toMatchObject({ code: "upgrade_release_not_found" });
    expect(resolveUpgradeRelease({ currentVersion: "2.0.0", releases: [release("1.4.0")], channel: "stable" }))
      .toMatchObject({ code: "upgrade_downgrade_blocked" });
  });

  it("resolves a higher release as an upgrade candidate", () => {
    expect(resolveUpgradeRelease({ currentVersion: "1.4.0", releases: [release("1.5.0")], channel: "stable" }))
      .toMatchObject({ ok: true, release: { version: "1.5.0" } });
  });
});
