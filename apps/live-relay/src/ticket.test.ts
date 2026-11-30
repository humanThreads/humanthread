import { createHmac, randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { LiveRelayRouter } from "./router";
import { verifyTicket } from "./server";
// The control plane signs tickets; the relay verifies them. Both sides own an
// independent implementation, so a cross-package test guards the wire format.
import { createLiveSessionTicket } from "../../web/src/lib/live-session/live-session-ticket";

const secret = "relay-ticket-secret-for-tests";
const sessionId = "a".repeat(32);
const now = new Date("2026-09-24T10:00:00.000Z");

function signedTicket(payload: Record<string, unknown>): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `lst1.${encoded}.${createHmac("sha256", secret).update(encoded).digest("base64url")}`;
}

function validPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    jti: randomUUID().replaceAll("-", ""),
    sessionId,
    kind: "control",
    iat: Math.floor(now.getTime() / 1000),
    exp: Math.floor(now.getTime() / 1000) + 60,
    ...overrides,
  };
}

describe("relay ticket verification", () => {
  it("accepts a control-plane issued ticket without sharing an implementation", () => {
    const issued = createLiveSessionTicket({ sessionId, kind: "execution", now, secret });

    expect(verifyTicket({
      ticket: issued.token,
      kind: "execution",
      sessionId,
      secret,
      now,
    })).toBe(true);
    expect(verifyTicket({
      ticket: issued.token,
      kind: "control",
      sessionId,
      secret,
      now,
    })).toBe(false);
  });

  it("accepts a signed ticket scoped to the requested session and kind", () => {
    expect(verifyTicket({
      ticket: signedTicket(validPayload()),
      kind: "control",
      sessionId,
      secret,
      now,
    })).toBe(true);
  });

  it("rejects malformed or unsigned ticket material without throwing", () => {
    for (const ticket of [
      "",
      "lst1",
      "lst1..",
      "lst1.not-base64.zzz",
      "lst1.bm90LWpzb24.signature",
      `lst1.${Buffer.from("[]").toString("base64url")}.sig`,
      "v1.aaaa.bbbb",
    ]) {
      expect(() => verifyTicket({ ticket, kind: "control", sessionId, secret, now })).not.toThrow();
      expect(verifyTicket({ ticket, kind: "control", sessionId, secret, now })).toBe(false);
    }
  });

  it("rejects a ticket signed for another session, kind, or expiry", () => {
    expect(verifyTicket({
      ticket: signedTicket(validPayload({ sessionId: "b".repeat(32) })),
      kind: "control",
      sessionId,
      secret,
      now,
    })).toBe(false);
    expect(verifyTicket({
      ticket: signedTicket(validPayload({ kind: "execution" })),
      kind: "control",
      sessionId,
      secret,
      now,
    })).toBe(false);
    expect(verifyTicket({
      ticket: signedTicket(validPayload({ exp: Math.floor(now.getTime() / 1000) - 1 })),
      kind: "control",
      sessionId,
      secret,
      now,
    })).toBe(false);
  });

  it("rejects a tampered payload that keeps a valid signature shape", () => {
    const ticket = signedTicket(validPayload());
    const [prefix, encoded, signature] = ticket.split(".");
    const tampered = Buffer.from(JSON.stringify(validPayload({ kind: "execution" }))).toString("base64url");
    expect(verifyTicket({
      ticket: `${prefix}.${tampered}.${signature}`,
      kind: "execution",
      sessionId,
      secret,
      now,
    })).toBe(false);
    expect(encoded).toBeTruthy();
  });
});

describe("relay page proxy and callback bounds", () => {
  it("routes a bounded page proxy frame to the attached sender and rejects traversal", () => {
    const router = new LiveRelayRouter();
    const sessionId = "c".repeat(32);
    router.registerSession({ sessionId, firstSequence: 1, lastSequence: 0 });
    router.attachViewer({
      sessionId,
      connectionId: "viewer_page",
      lastSequence: 0,
      send: () => undefined,
      sendText: () => undefined,
      disconnect: () => undefined,
    });
    const frames: unknown[] = [];
    router.attachPageProxySender(sessionId, (frame) => frames.push(frame));

    expect(router.requestPageProxy({
      sessionId,
      connectionId: "viewer_page",
      requestId: "request_page",
      interactionId: "interaction_page",
      method: "GET",
      path: "/pages/index.html",
      headers: { accept: "text/html" },
    })).toBe(true);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ requestId: "request_page", path: "/pages/index.html" });

    expect(() => router.requestPageProxy({
      sessionId,
      connectionId: "viewer_page",
      requestId: "request_escape",
      interactionId: "interaction_page",
      method: "GET",
      path: "/../secret.html",
      headers: {},
    })).toThrow(expect.objectContaining({ code: "live_session_invalid" }));
    expect(frames).toHaveLength(1);
  });

  it("caps a page callback before it reaches the execution process", () => {
    const router = new LiveRelayRouter();
    const sessionId = "d".repeat(32);
    router.registerSession({ sessionId, firstSequence: 1, lastSequence: 0 });
    const delivered: unknown[] = [];
    router.attachPageCallbackSender(sessionId, (frame) => delivered.push(frame));

    router.publishPageCallback(sessionId, {
      interactionId: "interaction_page",
      submissionId: "submission_1",
      answers: { decision: ["approve"] },
      body: "approved",
      occurredAt: "2026-11-02T00:00:00.000Z",
    });
    expect(delivered).toHaveLength(1);

    expect(() => router.publishPageCallback(sessionId, {
      interactionId: "interaction_page",
      submissionId: "submission_2",
      answers: {},
      body: "x".repeat(512 * 1024 + 1),
      occurredAt: "2026-11-02T00:00:01.000Z",
    })).toThrow(expect.objectContaining({ code: "live_session_backpressure" }));
    expect(delivered).toHaveLength(1);
  });

  it("keeps page proxy responses valid and bounded", () => {
    const router = new LiveRelayRouter();
    const sessionId = "e".repeat(32);
    router.registerSession({ sessionId, firstSequence: 1, lastSequence: 0 });
    expect(() => router.routePageProxyResponse(sessionId, {
      requestId: "request_page",
      status: 99,
      contentType: null,
      bodyBase64: "",
      checksum: "",
    })).toThrow(expect.objectContaining({ code: "live_session_invalid" }));
    expect(() => router.routePageProxyResponse(sessionId, {
      requestId: "request_page",
      status: 200,
      contentType: null,
      bodyBase64: Buffer.alloc(512 * 1024 + 1).toString("base64"),
      checksum: "a".repeat(64),
    })).toThrow(expect.objectContaining({ code: "live_session_backpressure" }));
  });
});
