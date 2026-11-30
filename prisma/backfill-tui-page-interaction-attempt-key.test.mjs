import { describe, expect, it } from "vitest";

import {
  TUI_PAGE_ATTEMPT_KEY_SENTINEL,
  attemptKeyOfAttemptId,
  planTuiPageInteractionAttemptKeyBackfill,
} from "./backfill-tui-page-interaction-attempt-key.mjs";

const interactions = [
  {
    id: "page_open",
    kind: "tui_page_interaction",
    loopNodeRunId: "node_run_1",
    activationNo: 1,
    attemptKey: TUI_PAGE_ATTEMPT_KEY_SENTINEL,
    createdAt: "2026-10-14T05:00:00.000Z",
  },
  {
    id: "page_bound",
    kind: "tui_page_interaction",
    loopNodeRunId: "node_run_2",
    activationNo: 1,
    attemptKey: "a".repeat(32),
    createdAt: "2026-10-14T05:00:00.000Z",
  },
  {
    id: "intervention_open",
    kind: "runtime_intervention",
    loopNodeRunId: "node_run_1",
    activationNo: 1,
    attemptKey: TUI_PAGE_ATTEMPT_KEY_SENTINEL,
    createdAt: "2026-10-14T05:00:00.000Z",
  },
];
const attempts = [
  { id: "attempt_1", loopNodeRunId: "node_run_1", attempt: 1, status: "failed", startedAt: "2026-10-14T04:00:00.000Z" },
  { id: "attempt_2", loopNodeRunId: "node_run_1", attempt: 2, status: "waiting_tui_interaction", startedAt: "2026-10-14T04:30:00.000Z" },
  { id: "attempt_3", loopNodeRunId: "node_run_1", attempt: 3, status: "running", startedAt: "2026-10-14T06:00:00.000Z" },
];

describe("planTuiPageInteractionAttemptKeyBackfill", () => {
  it("binds a historical page interaction to the Attempt that was live when it opened", () => {
    const plan = planTuiPageInteractionAttemptKeyBackfill({ interactions, attempts });

    // attempt_3 在交互创建之后才开始，不能算它的交互。
    expect(plan.updates).toEqual([
      { id: "page_open", attemptId: "attempt_2", attemptKey: attemptKeyOfAttemptId("attempt_2") },
    ]);
    expect(plan.updates[0].attemptKey).toMatch(/^[a-f0-9]{32}$/u);
    expect(plan.warnings).toEqual([]);
  });

  it("leaves non-page interactions and already bound rows untouched", () => {
    const plan = planTuiPageInteractionAttemptKeyBackfill({ interactions, attempts });

    expect(plan.updates.map((update) => update.id)).not.toContain("intervention_open");
    expect(plan.updates.map((update) => update.id)).not.toContain("page_bound");
  });

  it("is idempotent: a second run has nothing left to plan", () => {
    const first = planTuiPageInteractionAttemptKeyBackfill({ interactions, attempts });
    const applied = interactions.map((row) => {
      const update = first.updates.find((candidate) => candidate.id === row.id);
      return update ? { ...row, attemptKey: update.attemptKey } : row;
    });

    expect(planTuiPageInteractionAttemptKeyBackfill({ interactions: applied, attempts })).toEqual({
      updates: [],
      warnings: [],
    });
  });

  it("warns instead of guessing when the owning Attempt is gone", () => {
    const plan = planTuiPageInteractionAttemptKeyBackfill({
      interactions: [interactions[0]],
      attempts: [{ id: "attempt_9", loopNodeRunId: "node_run_other", attempt: 1, status: "failed", startedAt: null }],
    });

    expect(plan.updates).toEqual([]);
    expect(plan.warnings).toEqual(["attempt_missing:page_open"]);
  });
});
