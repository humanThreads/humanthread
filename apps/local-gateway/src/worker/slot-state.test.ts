import { describe, expect, it } from "vitest";

import {
  WORKER_BLOCK_REASONS,
  WORKER_HEALTH_VALUES,
  WORKER_LIFECYCLE_VALUES,
} from "./slot-state";

describe("Worker slot state contract", () => {
  it("keeps health, lifecycle and business blocking as separate exact enums", () => {
    expect(WORKER_HEALTH_VALUES).toEqual(["online", "degraded", "offline"]);
    expect(WORKER_LIFECYCLE_VALUES).toEqual([
      "dormant",
      "provisioning",
      "idle",
      "assigned",
      "preparing",
      "running",
      "blocked",
      "restarting",
      "maintenance",
      "quarantined",
      "terminating",
    ]);
    expect(WORKER_BLOCK_REASONS).toEqual([
      "platform_unreachable",
      "gateway_unreachable",
      "upstream_unavailable",
      "rate_limited",
      "budget_exhausted",
      "approval_pending",
      "storage_maintenance",
      "waiting_resume",
      "task_stalled",
      "credential_required",
    ]);
  });
});
