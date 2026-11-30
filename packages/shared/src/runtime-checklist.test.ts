import { describe, expect, it } from "vitest";
import { parseRuntimeChecklistMessage } from "./runtime-checklist";
import { RUNTIME_CHECKLIST_PROTOCOL_PROMPT } from "./runtime-checklist";

describe("runtime checklist protocol", () => {
  it("parses only a valid fenced checklist and normalizes null reason", () => {
    expect(parseRuntimeChecklistMessage([
      "Working through the task.",
      "```json",
      JSON.stringify({ humanThreadChecklist: [
        { id: "inspect", title: "Inspect repository", status: "not_started", reason: null },
        { id: "test", title: "Run tests", status: "failed", reason: "Tests are unavailable", evidenceRefs: [] },
      ] }),
      "```",
    ].join("\n"))).toEqual([
      { id: "inspect", title: "Inspect repository", status: "not_started", evidenceRefs: [] },
      { id: "test", title: "Run tests", status: "failed", reason: "Tests are unavailable", evidenceRefs: [] },
    ]);
  });

  it("ignores natural language, malformed JSON, duplicate ids, and invalid statuses", () => {
    expect(parseRuntimeChecklistMessage("I will inspect the repository.")).toBeNull();
    expect(parseRuntimeChecklistMessage("```json\n{broken\n```" )).toBeNull();
    expect(parseRuntimeChecklistMessage("```json\n" + JSON.stringify({ humanThreadChecklist: [
      { id: "same", title: "One", status: "not_started" },
      { id: "same", title: "Two", status: "not_started" },
    ] }) + "\n```" )).toBeNull();
    expect(parseRuntimeChecklistMessage("```json\n" + JSON.stringify({ humanThreadChecklist: [
      { id: "item", title: "Item", status: "done" },
    ] }) + "\n```" )).toBeNull();
  });
});

  it("tells the agent how to open a Worker-hosted page for a human decision", () => {
    // The page tools are only useful if the Agent is told they exist; without
    // this the model falls back to prose and the interaction never opens.
    expect(RUNTIME_CHECKLIST_PROTOCOL_PROMPT).toContain("open_tui_page_interaction");
    expect(RUNTIME_CHECKLIST_PROTOCOL_PROMPT).toContain("await_tui_page_interaction");
    expect(RUNTIME_CHECKLIST_PROTOCOL_PROMPT).toMatch(/Worker|worker/u);
  });

  it("tells the agent to re-enter the page wait while the submission is pending", () => {
    // The wait tool returns `pending` instead of blocking past the client's
    // tool timeout, so the protocol must require an immediate re-entry;
    // otherwise the model treats the return as an answer and ends the turn.
    expect(RUNTIME_CHECKLIST_PROTOCOL_PROMPT).toMatch(/pending/u);
    expect(RUNTIME_CHECKLIST_PROTOCOL_PROMPT).toMatch(
      /call await_tui_page_interaction again|immediately re-enter|call it again/iu,
    );
  });

  it("requires the agent to print the page link before it starts waiting", () => {
    // The human only learns the page URL from the Agent's own message, so the
    // link must be shown before the turn parks on
    // `await_tui_page_interaction`; otherwise the Loop waits on a page nobody
    // can open.
    expect(RUNTIME_CHECKLIST_PROTOCOL_PROMPT).toMatch(/URL/u);
    expect(RUNTIME_CHECKLIST_PROTOCOL_PROMPT).toMatch(
      /before (?:you )?call(?:ing)? await_tui_page_interaction/u,
    );
  });
