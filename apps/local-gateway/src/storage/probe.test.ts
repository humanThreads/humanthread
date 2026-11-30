import { describe, expect, it } from "vitest";

import { probeStorageSource } from "./probe";

describe("storage source probe", () => {
  it("rejects missing backend-specific fields before touching the network", async () => {
    await expect(probeStorageSource({ kind: "pvc", options: { namespace: "ns" } })).resolves.toMatchObject({
      ok: false,
      status: "invalid",
    });
    await expect(probeStorageSource({ kind: "nfs", options: { server: "bad host" } })).resolves.toMatchObject({
      ok: false,
      status: "invalid",
    });
    await expect(probeStorageSource({ kind: "webdav", options: { url: "ftp://example.com" } })).resolves.toMatchObject({
      ok: false,
      status: "invalid",
    });
  });
});
