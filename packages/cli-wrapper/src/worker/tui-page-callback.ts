import { createHash } from "node:crypto";

export interface WorkerPageCallback {
  interactionId: string;
  submissionId: string;
  answers: Record<string, string[]>;
  body: string;
}

function callbackError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/**
 * Returns the human submission to the provider thread that is already waiting.
 *
 * The TUI/app-server thread owns execution, so the callback is delivered as a
 * structured `turn/steer` input. Writing the PTY would let terminal editing
 * keystrokes corrupt the payload, and starting a new turn would create a second
 * execution context for the same Loop attempt. Codex requires the active turn
 * id as a precondition, so the steer cannot be built from the thread id alone.
 */
export async function injectTuiPageCallback(input: {
  request(method: string, params?: unknown): Promise<unknown>;
  threadId: string;
  /** Active turn the waiting tool call belongs to; required by `turn/steer`. */
  expectedTurnId?: string;
  callback: WorkerPageCallback;
  writePty?: (bytes: Uint8Array) => void | Promise<void>;
}): Promise<{ accepted: true }> {
  if (!input.threadId.trim()) throw callbackError("provider_tui_invalid", "Provider thread id is required");
  const expectedTurnId = input.expectedTurnId?.trim() ?? "";
  if (!expectedTurnId) throw callbackError("provider_tui_invalid", "Provider turn id is required");
  const submissionDigest = createHash("sha256")
    .update(JSON.stringify({
      answers: input.callback.answers,
      body: input.callback.body,
    }))
    .digest("hex");
  try {
    await input.request("turn/steer", {
      threadId: input.threadId,
      expectedTurnId,
      input: [{
        type: "text",
        text: JSON.stringify({
          kind: "humanthread_tui_page_submission",
          interactionId: input.callback.interactionId,
          submissionId: input.callback.submissionId,
          submissionDigest,
          answers: input.callback.answers,
          body: input.callback.body,
        }),
      }],
    });
  } catch {
    // The locked Codex version must support structured steering. Falling back
    // to keyboard bytes would desynchronize the TUI and the waiting tool call.
    throw callbackError("provider_tui_unsupported", "Codex TUI does not support page callback injection");
  }
  return { accepted: true };
}
