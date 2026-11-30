import { beforeEach, describe, expect, it, vi } from "vitest";

import { fetchWorkerPageResource, type WorkerPageProxySocket } from "./worker-page-proxy";

const INTERACTION_ID = "a".repeat(32);
const SESSION_ID = "b".repeat(32);

/** Minimal relay socket: records frames and lets a test script the replies. */
class FakeSocket implements WorkerPageProxySocket {
  static instances: FakeSocket[] = [];
  readyState = 0;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit("open", {});
    });
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((entry) => entry !== listener));
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  emit(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  reply(payload: Record<string, unknown>): void {
    this.emit("message", { data: JSON.stringify(payload) });
  }

  lastFrame(): Record<string, unknown> {
    return JSON.parse(this.sent.at(-1) ?? "{}") as Record<string, unknown>;
  }
}

function dependencies() {
  return {
    socketFactory: (url: string) => new FakeSocket(url),
    issueTicket: vi.fn(() => ({ token: "lst1.payload.signature" })),
    relayUrl: "ws://relay.local/live-session/control",
    backoffMs: [0, 0, 0] as const,
  };
}

describe("worker page proxy client", () => {
  beforeEach(() => {
    // Sockets are recorded statically so a test can inspect the hop; each test
    // must start from an empty list or it counts the previous test's sockets.
    FakeSocket.instances = [];
  });

  it("asks the Relay for the interaction entry and returns the decoded body", async () => {
    const deps = dependencies();
    const promise = fetchWorkerPageResource({
      interactionId: INTERACTION_ID,
      liveSessionId: SESSION_ID,
      path: "/smoke/interaction.html",
      entryPath: "smoke/interaction.html",
    }, deps);
    await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    const socket = FakeSocket.instances[0]!;
    expect(socket.url).toContain(`sessionId=${SESSION_ID}`);
    expect(socket.url).toContain("scope=viewer");

    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    const frame = socket.lastFrame();
    expect(frame).toMatchObject({
      type: "control.pageProxyRequest",
      interactionId: INTERACTION_ID,
      method: "GET",
      path: "/smoke/interaction.html",
      entryPath: "smoke/interaction.html",
    });
    socket.reply({
      type: "server.pageProxyResponse",
      requestId: frame.requestId,
      status: 200,
      contentType: "text/html; charset=utf-8",
      bodyBase64: Buffer.from("<p>hello</p>").toString("base64"),
      checksum: "sum",
    });

    const resource = await promise;
    expect(resource.status).toBe(200);
    expect(resource.contentType).toBe("text/html; charset=utf-8");
    expect(resource.body.toString("utf8")).toBe("<p>hello</p>");
    expect(socket.readyState).toBe(3);
  });

  it("retries while the execution node is offline and succeeds once it returns", async () => {
    const deps = dependencies();
    const promise = fetchWorkerPageResource({
      interactionId: INTERACTION_ID,
      liveSessionId: SESSION_ID,
      path: "/index.html",
    }, deps);
    await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    const first = FakeSocket.instances[0]!;
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    first.reply({
      type: "server.pageProxyResponse",
      requestId: first.lastFrame().requestId,
      status: 503,
      contentType: null,
      bodyBase64: "",
      checksum: "",
      errorCode: "proxy_target_offline",
    });

    await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(2));
    const second = FakeSocket.instances[1]!;
    await vi.waitFor(() => expect(second.sent).toHaveLength(1));
    second.reply({
      type: "server.pageProxyResponse",
      requestId: second.lastFrame().requestId,
      status: 200,
      contentType: "text/html; charset=utf-8",
      bodyBase64: Buffer.from("recovered").toString("base64"),
      checksum: "sum",
    });

    const recovered = await promise;
    expect(recovered.status).toBe(200);
    expect(recovered.body.toString("utf8")).toBe("recovered");
  });

  it("fails with a retryable code when the node never returns", async () => {
    const deps = { ...dependencies(), backoffMs: [0] as const };
    const promise = fetchWorkerPageResource({
      interactionId: INTERACTION_ID,
      liveSessionId: SESSION_ID,
      path: "/index.html",
    }, deps);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await vi.waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(attempt));
      const socket = FakeSocket.instances[attempt]!;
      await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
      socket.reply({
        type: "server.pageProxyResponse",
        requestId: socket.lastFrame().requestId,
        status: 503,
        contentType: null,
        bodyBase64: "",
        checksum: "",
        errorCode: "proxy_target_offline",
      });
    }

    await expect(promise).rejects.toMatchObject({ code: "worker_page_offline" });
  });

  it("refuses a path that could escape the interaction root", async () => {
    const deps = dependencies();

    await expect(fetchWorkerPageResource({
      interactionId: INTERACTION_ID,
      liveSessionId: SESSION_ID,
      path: "/../secret.html",
    }, deps)).rejects.toMatchObject({ code: "worker_page_path_invalid" });
    expect(FakeSocket.instances).toHaveLength(0);
  });
});

describe("worker page proxy direct-first fallback", () => {
  beforeEach(() => {
    FakeSocket.instances = [];
  });

  it("serves the page from the direct gateway proxy without opening a relay socket", async () => {
    const direct = vi.fn(async () => ({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: Buffer.from("<html>direct</html>"),
    }));
    const resource = await fetchWorkerPageResource({
      interactionId: INTERACTION_ID,
      liveSessionId: SESSION_ID,
      path: "/index.html",
      entryPath: "index.html",
    }, { ...dependencies(), gatewayProxy: direct });

    expect(resource.body.toString("utf8")).toContain("direct");
    expect(direct).toHaveBeenCalledTimes(1);
    expect(FakeSocket.instances).toHaveLength(0);
  });

  it("falls back to the relay when the direct gateway is offline", async () => {
    const direct = vi.fn(async () => {
      throw Object.assign(new Error("offline"), { code: "worker_page_offline" });
    });
    const promise = fetchWorkerPageResource({
      interactionId: INTERACTION_ID,
      liveSessionId: SESSION_ID,
      path: "/index.html",
    }, { ...dependencies(), gatewayProxy: direct });
    await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    const socket = FakeSocket.instances[0]!;
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    socket.reply({
      type: "server.pageProxyResponse",
      requestId: socket.lastFrame().requestId,
      status: 200,
      contentType: "text/html",
      bodyBase64: Buffer.from("<html>relay</html>").toString("base64"),
      checksum: "",
    });

    const resource = await promise;
    expect(resource.body.toString("utf8")).toContain("relay");
    expect(direct).toHaveBeenCalledTimes(1);
  });

  it("rejects an unsafe path before either transport is used", async () => {
    const direct = vi.fn(async () => ({
      status: 200,
      contentType: "text/html",
      body: Buffer.from("unexpected"),
    }));
    await expect(fetchWorkerPageResource({
      interactionId: INTERACTION_ID,
      liveSessionId: SESSION_ID,
      path: "/../secret.html",
    }, { ...dependencies(), gatewayProxy: direct })).rejects.toMatchObject({
      code: "worker_page_path_invalid",
    });
    expect(direct).not.toHaveBeenCalled();
    expect(FakeSocket.instances).toHaveLength(0);
  });
});
