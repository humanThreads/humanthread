import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { prototypeChecksumMatches } from "./prototype-integrity";

describe("prototypeChecksumMatches", () => {
  it("fails closed on checksum mismatch or malformed digest", () => {
    const bytes = new TextEncoder().encode("hello");
    const good = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    expect(prototypeChecksumMatches(bytes, good)).toBe(true);
    expect(prototypeChecksumMatches(bytes, `sha256:${"a".repeat(64)}`)).toBe(false);
    expect(prototypeChecksumMatches(bytes, "latest")).toBe(false);
  });
});
