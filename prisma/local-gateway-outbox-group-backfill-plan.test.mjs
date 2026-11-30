import assert from "node:assert/strict";
import test from "node:test";

import { planLocalGatewayOutboxGroupBackfill } from "./local-gateway-outbox-group-backfill-plan.mjs";

test("backfills the HA group onto outbox rows from their event inbox", () => {
  assert.deepEqual(planLocalGatewayOutboxGroupBackfill(
    [
      { id: "1", eventInboxId: "event-a", haGroupId: null },
      { id: "2", eventInboxId: "event-b", haGroupId: "group-b" },
      { id: "3", eventInboxId: null, haGroupId: null },
    ],
    [
      { id: "event-a", haGroupId: "group-a" },
      { id: "event-b", haGroupId: "group-b" },
    ],
  ), [{
    id: "1",
    haGroupId: "group-a",
    previousHaGroupId: null,
  }]);
});

test("refuses to overwrite an outbox row that already belongs to another group", () => {
  assert.throws(() => planLocalGatewayOutboxGroupBackfill(
    [{ id: "conflict", eventInboxId: "event-a", haGroupId: "group-b" }],
    [{ id: "event-a", haGroupId: "group-a" }],
  ), /gateway_outbox_group_conflict:conflict/u);
});
