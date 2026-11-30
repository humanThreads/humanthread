import { issueLiveSessionViewerTicket } from "@/lib/live-session/live-session-store";

/**
 * The Relay speaks the same frames the browser used to speak. The platform now
 * opens that hop itself so the Worker's markup can be served as the document
 * instead of being embedded in a platform-owned shell.
 */
export interface WorkerPageProxySocket {
  readyState: number;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
  send(data: string): void;
  close(): void;
}

export interface WorkerPageResource {
  status: number;
  contentType: string | null;
  body: Buffer;
}

export interface WorkerPageProxyDependencies {
  socketFactory?: (url: string) => WorkerPageProxySocket;
  issueTicket?: (input: { sessionId: string }) => { token: string };
  relayUrl?: string;
  /** One extra attempt per entry; the last entry repeats as the cap. */
  backoffMs?: readonly number[];
  /**
   * Direct gateway page proxy. When the member's browser can reach the company
   * gateway, the platform probes it first and serves the page from there; the
   * relay remains the fallback so a degraded direct path never blanks the page.
   */
  gatewayProxy?: (input: {
    path: string;
    entryPath?: string;
    accept?: string;
  }) => Promise<WorkerPageResource>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
/**
 * A Worker restart is routine, so a page fetch absorbs it instead of failing:
 * the browser only sees a page after this budget, not a transient error.
 */
const DEFAULT_BACKOFF_MS = [300, 1_200, 3_000] as const;
const DEFAULT_RELAY_URL = "ws://humanthread-live-relay:3101/live-session/control";
const MAX_PATH_LENGTH = 512;

function proxyError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/**
 * Inside the cluster the Relay is reached by service name; on a Compose host it
 * is the compose service name. The override keeps local development honest.
 */
export function resolveLiveRelayControlUrl(): string {
  const configured = process.env.HUMANTHREAD_LIVE_RELAY_WS_URL?.trim();
  return configured || DEFAULT_RELAY_URL;
}

export function assertWorkerPageProxyPath(path: string): string {
  const value = path.trim();
  if (
    !value.startsWith("/")
    || value.startsWith("//")
    || value.includes("..")
    || value.includes("\\")
    || value.length > MAX_PATH_LENGTH
    || /[\u0000-\u001F\u007F]/u.test(value)
  ) {
    throw proxyError("worker_page_path_invalid", "Worker page path is invalid");
  }
  return value;
}

function defaultSocketFactory(url: string): WorkerPageProxySocket {
  const Constructor = (globalThis as unknown as {
    WebSocket?: new (url: string) => WorkerPageProxySocket;
  }).WebSocket;
  if (!Constructor) throw proxyError("worker_page_gateway_unavailable", "WebSocket client is unavailable");
  return new Constructor(url);
}

/**
 * Fetches one resource from the Worker that owns this interaction. Returns the
 * bytes unmodified: the caller decides whether they are a document or an asset.
 */
export async function fetchWorkerPageResource(
  input: {
    interactionId: string;
    liveSessionId: string;
    path: string;
    entryPath?: string;
    accept?: string;
    timeoutMs?: number;
  },
  dependencies: WorkerPageProxyDependencies = {},
): Promise<WorkerPageResource> {
  const path = assertWorkerPageProxyPath(input.path);
  if (dependencies.gatewayProxy) {
    try {
      return await dependencies.gatewayProxy({
        path,
        ...(input.entryPath === undefined ? {} : { entryPath: input.entryPath }),
        ...(input.accept === undefined ? {} : { accept: input.accept }),
      });
    } catch {
      // The direct transport is best-effort; the relay is the reviewed fallback
      // and its own retry budget below handles a restarting Worker.
    }
  }
  const backoffMs = dependencies.backoffMs ?? DEFAULT_BACKOFF_MS;
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= backoffMs.length; attempt += 1) {
    if (attempt > 0) {
      const wait = backoffMs[Math.min(attempt - 1, backoffMs.length - 1)] ?? 0;
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    }
    try {
      return await requestWorkerPageResource({ ...input, path }, dependencies);
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
      // Only "the node is not attached right now" is worth another attempt;
      // anything else is a real answer from the Worker.
      if (code !== "worker_page_offline") throw error;
      lastError = error;
    }
  }
  throw lastError ?? proxyError("worker_page_offline", "Worker page target is offline");
}

function requestWorkerPageResource(
  input: {
    interactionId: string;
    liveSessionId: string;
    path: string;
    entryPath?: string;
    accept?: string;
    timeoutMs?: number;
  },
  dependencies: WorkerPageProxyDependencies,
): Promise<WorkerPageResource> {
  const socketFactory = dependencies.socketFactory ?? defaultSocketFactory;
  const issueTicket = dependencies.issueTicket
    ?? ((request: { sessionId: string }) => issueLiveSessionViewerTicket({ sessionId: request.sessionId }));
  const relayUrl = dependencies.relayUrl ?? resolveLiveRelayControlUrl();
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const requestId = globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 32);
  const url = new URL(relayUrl);
  url.searchParams.set("sessionId", input.liveSessionId);
  url.searchParams.set("scope", "viewer");
  url.searchParams.set("ticket", issueTicket({ sessionId: input.liveSessionId }).token);

  return new Promise<WorkerPageResource>((resolve, reject) => {
    let settled = false;
    let socket: WorkerPageProxySocket;
    try {
      socket = socketFactory(url.toString());
    } catch (cause) {
      reject(proxyError("worker_page_gateway_unavailable", cause instanceof Error ? cause.message : "Relay unavailable"));
      return;
    }
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("message", onMessage);
      socket.removeEventListener("error", onError);
      try {
        socket.close();
      } catch {
        // Closing a socket that already failed is not an error worth reporting.
      }
      settle();
    };
    const timer = setTimeout(() => {
      finish(() => reject(proxyError("worker_page_timeout", "Worker page request timed out")));
    }, timeoutMs);
    const onOpen = () => {
      socket.send(JSON.stringify({
        type: "control.pageProxyRequest",
        requestId,
        interactionId: input.interactionId,
        method: "GET",
        path: input.path,
        ...(input.entryPath === undefined ? {} : { entryPath: input.entryPath }),
        headers: { accept: input.accept ?? "text/html,text/css,application/json,image/*" },
      }));
    };
    const onMessage = (event: unknown) => {
      const data = event && typeof event === "object" && "data" in event
        ? (event as { data: unknown }).data
        : null;
      if (typeof data !== "string") return;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(data) as Record<string, unknown>;
      } catch {
        return;
      }
      if (message.type !== "server.pageProxyResponse" || message.requestId !== requestId) return;
      if (typeof message.errorCode === "string") {
        finish(() => reject(message.errorCode === "proxy_target_offline"
          ? proxyError("worker_page_offline", "Worker page target is offline")
          : proxyError(message.errorCode as string, "Worker page request failed")));
        return;
      }
      if (typeof message.status !== "number" || typeof message.bodyBase64 !== "string") {
        finish(() => reject(proxyError("worker_page_response_invalid", "Worker page response is invalid")));
        return;
      }
      const body = Buffer.from(message.bodyBase64, "base64");
      finish(() => resolve({
        status: message.status as number,
        contentType: typeof message.contentType === "string" ? message.contentType : null,
        body,
      }));
    };
    const onError = () => {
      finish(() => reject(proxyError("worker_page_gateway_unavailable", "Relay connection failed")));
    };
    socket.addEventListener("open", onOpen);
    socket.addEventListener("message", onMessage);
    socket.addEventListener("error", onError);
  });
}
