import { describe, expect, it } from "vitest";

import { POST } from "./route";

describe("project repository credentials route", () => {
  it("retires platform writes and keeps secrets out of the request path", async () => {
    const response = await POST();

    expect(response.status).toBe(410);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      code: "legacy_worker_path_retired",
    });
  });
});
