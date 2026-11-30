import { describe, expect, it, vi } from "vitest";

import { injectTuiPageCallback } from "./tui-page-callback";

describe("TUI page callback injection", () => {
  it("steers the callback into the same provider thread without touching the PTY", async () => {
    const request = vi.fn().mockResolvedValue({});
    const writePty = vi.fn();

    await expect(injectTuiPageCallback({
      request,
      writePty,
      threadId: "thread_1",
      expectedTurnId: "turn_1",
      callback: {
        interactionId: "interaction_1",
        submissionId: "submission_1",
        answers: { decision: ["approve"] },
        body: "approved",
      },
    })).resolves.toEqual({ accepted: true });

    // Codex 0.160.0 marks expectedTurnId as required, so the steer must carry
    // the active turn id or the provider rejects the callback.
    expect(request).toHaveBeenCalledWith("turn/steer", expect.objectContaining({
      threadId: "thread_1",
      expectedTurnId: "turn_1",
      input: [expect.objectContaining({ type: "text" })],
    }));
    expect(writePty).not.toHaveBeenCalled();
  });

  it("reports an unsupported provider instead of silently degrading", async () => {
    const request = vi.fn().mockRejectedValue(Object.assign(new Error("method not found"), { code: "provider_error" }));

    await expect(injectTuiPageCallback({
      request,
      threadId: "thread_1",
      expectedTurnId: "turn_1",
      callback: {
        interactionId: "interaction_1",
        submissionId: "submission_1",
        answers: {},
        body: "",
      },
    })).rejects.toMatchObject({ code: "provider_tui_unsupported" });
  });

  it("sends the submission to the waiting Agent with a bounded digest", async () => {
    const request = vi.fn().mockResolvedValue({});

    await injectTuiPageCallback({
      request,
      threadId: "thread_1",
      expectedTurnId: "turn_1",
      callback: {
        interactionId: "interaction_1",
        submissionId: "submission_1",
        answers: { decision: ["approve"] },
        body: "approved",
      },
    });

    const payload = JSON.stringify(request.mock.calls[0]![1]);
    expect(payload).toContain("submissionDigest");
    expect(payload).toContain("approve");
    expect(payload.length).toBeLessThan(64 * 1024);
  });
});

  it("rejects a callback that cannot name the active turn", async () => {
    const request = vi.fn().mockResolvedValue({});

    await expect(injectTuiPageCallback({
      request,
      threadId: "thread_1",
      callback: {
        interactionId: "interaction_1",
        submissionId: "submission_1",
        answers: {},
        body: "",
      },
    })).rejects.toMatchObject({ code: "provider_tui_invalid" });

    expect(request).not.toHaveBeenCalled();
  });

it("delivers revision text intact to the original thread", async () => {
  const request = vi.fn().mockResolvedValue({});
  await injectTuiPageCallback({request, threadId: "thread_1", expectedTurnId: "turn_1", callback: {
    interactionId: "interaction_1", submissionId: "submission_1", answers: {decision: ["revise"]}, body: "请调整第二场景，保留人物知识边界。"
  }});
  const payload = JSON.parse(request.mock.calls[0]![1].input[0].text);
  expect(payload.body).toBe("请调整第二场景，保留人物知识边界。");
});
