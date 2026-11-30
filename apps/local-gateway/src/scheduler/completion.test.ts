import { describe, expect, it } from "vitest";

import { confirmTaskCompletion } from "./completion";

describe("task completion gates", () => {
  it("keeps success blocked until every delivery and cleanup gate is confirmed", async () => {
    await expect(confirmTaskCompletion({
      delivery: "ok",
      artifacts: "ok",
      receipts: "ok",
      cleanup: "failed",
    })).resolves.toEqual({
      state: "cleanup_pending",
      canSucceed: false,
      failedGates: ["cleanup"],
    });
  });

  it("succeeds only when delivery, artifacts, receipts and cleanup are all confirmed", async () => {
    await expect(confirmTaskCompletion({
      delivery: "ok",
      artifacts: "ok",
      receipts: "ok",
      cleanup: "ok",
    })).resolves.toEqual({ state: "succeeded", canSucceed: true, failedGates: [] });
  });
});
