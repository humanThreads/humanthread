import WebSocket from "ws";

const SESSION_ID_PATTERN = /^[a-f0-9]{32}$/u;
const DEFAULT_INITIAL_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_RECONNECT_DELAY_MS = 1_000;
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

interface WorkerConnectorSocket {
  readyState: number;
  send(value: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface WorkerLiveSessionConnector {
  start(): Promise<void>;
  heartbeat(): Promise<void>;
  publish(bytes: Uint8Array): Promise<void>;
  publishPhase(phase: WorkerLiveSessionPhase): Promise<void>;
  /**
   * Rebinds terminal input/resize once the PTY exists. The connector opens
   * before worktree preparation, so the first handlers have no TUI to target.
   */
  attachInputHandlers(handlers: {
    onInput(bytes: Uint8Array): void | Promise<void>;
    onResize?(size: { rows: number; cols: number }): void | Promise<void>;
  }): void;
  /**
   * Supplies historical chunks for a viewer that asked to replay from a cursor.
   * The Worker owns the only durable copy of the terminal stream, so the relay
   * can only answer a replay request by asking the execution side for it.
   */
  attachReplayHandler(handler: (request: { requestId: string; afterSequence: number }) => void | Promise<void>): void;
  /** Handles one page proxy request forwarded by the relay. */
  attachPageProxyHandler(handler: (request: WorkerPageProxyRequest) => Promise<WorkerPageProxyResponse>): void;
  /** Receives a human submission forwarded by the platform. */
  attachPageCallbackHandler(handler: (callback: {
    interactionId: string;
    submissionId: string;
    answers: Record<string, string[]>;
    body: string;
    occurredAt: string;
  }) => void | Promise<void>): void;
  /** Registers one Worker-hosted page on behalf of the platform. */
  attachPageRegisterHandler(handler: (request: {
    interactionId: string;
    entryPath: string;
    assets?: readonly string[];
  }) => Promise<{ entryPath: string }>): void;
  /** Re-emits a historical chunk as part of the single monotonic output stream. */
  publishReplayChunk(chunk: { sequence: number; bytes: Uint8Array }): void;
  /** Reports whether the requested replay range can be served. */
  publishReplayState(state: {
    requestId: string;
    status: "ready" | "unavailable";
    firstSequence?: number;
    lastSequence?: number;
  }): void;
  /** Sends one human submission callback to the waiting TUI. */
  publishPageCallback(callback: {
    interactionId: string;
    submissionId: string;
    answers: Record<string, string[]>;
    body: string;
    occurredAt: Date;
  }): void;
  /** Confirms that the TUI accepted the callback. */
  publishPageCallbackAck(input: {
    interactionId: string;
    submissionId: string;
    accepted: boolean;
    tuiSessionId: string;
  }): void;
  close(): Promise<void>;
  state(): "connecting" | "online" | "reconnecting" | "closed";
  /** Bytes held for replay while the relay is offline. Diagnostic surface only. */
  bufferedBytes?(): number;
}

export interface WorkerPageProxyRequest {
  requestId: string;
  interactionId: string;
  method: "GET" | "HEAD";
  path: string;
  headers: Record<string, string>;
  /** Entry the platform registered for this interaction, used for first-use. */
  entryPath?: string;
}

export interface WorkerPageProxyResponse {
  status: number;
  contentType: string;
  bodyBase64: string;
  checksum: string;
}

/**
 * Display-only snapshot of the Worker's current execution boundary. It never
 * carries terminal bytes, so it must not enter the journal or output sequence.
 */
export interface WorkerLiveSessionPhase {
  phase: string;
  status: "pending" | "running" | "succeeded" | "failed" | "skipped";
  startedAt: string;
  finishedAt: string | null;
  code: string | null;
  summary: string | null;
}

export function createWorkerLiveSessionConnector(input: {
  relayUrl: string;
  sessionId: string;
  workerPoolSessionToken: string;
  attemptNo?: number;
  leaseGeneration?: number;
  connect?: (input: { url: string; headers: Record<string, string> }) => WorkerConnectorSocket;
  /**
   * Mints a fresh execution ticket for this session. The ticket a claim hands
   * out expires after 60 seconds, so every reconnect after that has to ask the
   * platform again instead of retrying a dead URL forever.
   */
  refreshRelayUrl?: () => Promise<{ relayUrl: string; authorization: string }>;
  heartbeatMs: number;
  now(): Date;
  onInput(bytes: Uint8Array): void | Promise<void>;
  /** Terminal geometry reported by the controlling viewer. */
  onResize?(size: { rows: number; cols: number }): void | Promise<void>;
  onInputError?(error: unknown): void;
  initialConnectTimeoutMs?: number;
  reconnectDelayMs?: number;
  maxBufferedBytes?: number;
}): WorkerLiveSessionConnector {
  if (!SESSION_ID_PATTERN.test(input.sessionId)) throw connectorError("live_session_invalid", "Live session id is invalid");
  if (!input.workerPoolSessionToken.trim()) {
    throw connectorError("internal_connector_offline", "Worker pool session is required");
  }
  if (!Number.isSafeInteger(input.heartbeatMs) || input.heartbeatMs < 250) {
    throw connectorError("live_session_invalid", "Connector heartbeat interval is invalid");
  }
  const initialConnectTimeoutMs = input.initialConnectTimeoutMs ?? DEFAULT_INITIAL_CONNECT_TIMEOUT_MS;
  if (!Number.isSafeInteger(initialConnectTimeoutMs) || initialConnectTimeoutMs < 1) {
    throw connectorError("live_session_invalid", "Connector connect timeout is invalid");
  }
  const reconnectDelayMs = input.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
  if (!Number.isSafeInteger(reconnectDelayMs) || reconnectDelayMs < 0) {
    throw connectorError("live_session_invalid", "Connector reconnect delay is invalid");
  }
  const maxBufferedBytes = input.maxBufferedBytes ?? MAX_BUFFERED_BYTES;
  if (!Number.isSafeInteger(maxBufferedBytes) || maxBufferedBytes < 1) {
    throw connectorError("live_session_invalid", "Connector buffer limit is invalid");
  }
  let url: URL;
  try {
    url = new URL(input.relayUrl);
  } catch {
    throw connectorError("internal_connector_offline", "Relay URL is invalid");
  }
  if (url.protocol !== "wss:") throw connectorError("internal_connector_offline", "Relay must use WSS");
  url.searchParams.set("sessionId", input.sessionId);
  const connect = input.connect ?? ((connection) => new WebSocket(connection.url, { headers: connection.headers }));
  let socket: WorkerConnectorSocket | null = null;
  let status: ReturnType<WorkerLiveSessionConnector["state"]> = "closed";
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let controller = false;
  let inputHandlers: {
    onInput(bytes: Uint8Array): void | Promise<void>;
    onResize?(size: { rows: number; cols: number }): void | Promise<void>;
  } = {
    onInput: input.onInput,
    ...(input.onResize ? { onResize: input.onResize } : {}),
  };
  let replayHandler: ((request: { requestId: string; afterSequence: number }) => void | Promise<void>) | null = null;
  let pageProxyHandler: ((request: WorkerPageProxyRequest) => Promise<WorkerPageProxyResponse>) | null = null;
  let pageCallbackHandler: ((callback: {
    interactionId: string;
    submissionId: string;
    answers: Record<string, string[]>;
    body: string;
    occurredAt: string;
  }) => void | Promise<void>) | null = null;
  let pageRegisterHandler: ((request: {
    interactionId: string;
    entryPath: string;
    assets?: readonly string[];
  }) => Promise<{ entryPath: string }>) | null = null;
  // Terminal bytes produced while the relay handshake or a reconnect is in
  // flight are buffered instead of rejected. A rejected publish surfaces on the
  // app-server notification path where nothing can catch it, which used to take
  // down the whole worker process and leave the browser on a black terminal.
  let buffered: Uint8Array[] = [];
  let bufferedBytes = 0;

  // Read through a helper so TypeScript does not narrow the mutable status
  // across the async handshake path.
  const isClosed = () => status === "closed";
  const canSend = () => Boolean(socket) && socket?.readyState === WebSocket.OPEN && status === "online";

  const send = (payload: Record<string, unknown>) => {
    if (!canSend()) return;
    socket?.send(JSON.stringify(payload));
  };

  const trimBuffer = () => {
    while (bufferedBytes > maxBufferedBytes && buffered.length > 0) bufferedBytes -= buffered.shift()!.byteLength;
  };

  const flushBuffer = () => {
    if (!canSend() || buffered.length === 0) return;
    const pending = buffered;
    buffered = [];
    bufferedBytes = 0;
    for (const [index, chunk] of pending.entries()) {
      try {
        socket?.send(chunk);
      } catch {
        // A socket that fails mid-flush keeps the unsent tail so a reconnect
        // can replay it instead of silently dropping terminal history.
        buffered = pending.slice(index);
        bufferedBytes = buffered.reduce((sum, value) => sum + value.byteLength, 0);
        trimBuffer();
        controller = false;
        socket = null;
        status = "reconnecting";
        scheduleReconnect();
        return;
      }
    }
  };

  const scheduleReconnect = () => {
    if (reconnectTimer || isClosed()) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (isClosed()) return;
      void open().catch(() => scheduleReconnect());
    }, reconnectDelayMs);
    reconnectTimer.unref?.();
  };

  const attach = (created: WorkerConnectorSocket) => {
    created.on("open", () => {
      status = "online";
      socket = created;
      send({
        type: "execution.hello",
        protocol: 1,
        sessionId: input.sessionId,
        at: input.now().toISOString(),
      });
      flushBuffer();
    });
    created.on("message", (data, isBinary) => {
      if (isBinary) return;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(String(data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (message.type === "control.claimed") {
        controller = true;
        return;
      }
      if (message.type === "control.released") {
        controller = false;
        return;
      }
      if (message.type === "control.input" && controller && typeof message.bytesBase64 === "string") {
        const bytes = Buffer.from(message.bytesBase64, "base64");
        if (bytes.byteLength > 0 && bytes.byteLength <= 256 * 1024) {
          // Viewer input is best effort: a detached or restarting PTY must not
          // break the execution socket that also carries terminal output. An
          // uncaught rejection here would kill the whole worker process.
          Promise.resolve(inputHandlers.onInput(bytes)).catch((error) => input.onInputError?.(error));
        }
      }
      if (message.type === "control.resize" && controller) {
        const rows = message.rows;
        const cols = message.cols;
        if (typeof rows === "number" && typeof cols === "number") {
          // Resize is best effort for the same reason input is: a detached PTY
          // must not take down the execution socket carrying terminal output.
          Promise.resolve(inputHandlers.onResize?.({ rows, cols })).catch((error) => input.onInputError?.(error));
        }
      }
      if (message.type === "control.replay" && typeof message.requestId === "string") {
        const afterSequence = typeof message.afterSequence === "number" ? message.afterSequence : 0;
        // Replay is best effort: a journal read failure must not break the live
        // terminal stream that shares this socket.
        Promise.resolve(replayHandler?.({ requestId: message.requestId, afterSequence }))
          .catch((error) => input.onInputError?.(error));
      }
      if (message.type === "proxy.request" && typeof message.requestId === "string") {
        const method = message.method;
        const interactionId = message.interactionId;
        const path = message.path;
        const headers = message.headers;
        const entryPath = message.entryPath;
        if (
          (method === "GET" || method === "HEAD")
          && typeof interactionId === "string"
          && typeof path === "string"
          && headers
          && typeof headers === "object"
          && !Array.isArray(headers)
        ) {
          const request: WorkerPageProxyRequest = {
            requestId: message.requestId,
            interactionId,
            method,
            path,
            headers: headers as Record<string, string>,
            ...(typeof entryPath === "string" ? { entryPath } : {}),
          };
          const handler = pageProxyHandler;
          if (!handler) return;
          Promise.resolve(handler(request))
            .then((response) => {
              send({
                type: "execution.proxyResponse",
                requestId: request.requestId,
                status: response.status,
                contentType: response.contentType,
                bodyBase64: response.bodyBase64,
                checksum: response.checksum,
              });
            })
            .catch((error) => input.onInputError?.(error));
        }
      }
      if (message.type === "tui.page.callback" && typeof message.interactionId === "string") {
        const callback = message as unknown as {
          interactionId: string;
          submissionId?: unknown;
          answers?: unknown;
          body?: unknown;
          occurredAt?: unknown;
        };
        if (
          typeof callback.submissionId === "string"
          && callback.answers
          && typeof callback.answers === "object"
          && !Array.isArray(callback.answers)
          && typeof callback.body === "string"
          && typeof callback.occurredAt === "string"
        ) {
          Promise.resolve(pageCallbackHandler?.({
            interactionId: callback.interactionId,
            submissionId: callback.submissionId,
            answers: callback.answers as Record<string, string[]>,
            body: callback.body,
            occurredAt: callback.occurredAt,
          })).catch((error) => input.onInputError?.(error));
        }
      }
      if (message.type === "tui.page.register" && typeof message.interactionId === "string") {
        const registration = message as unknown as {
          interactionId: string;
          entryPath?: unknown;
          assets?: unknown;
        };
        if (typeof registration.entryPath === "string") {
          const assets = Array.isArray(registration.assets)
            ? registration.assets.filter((value): value is string => typeof value === "string")
            : undefined;
          const registerHandler = pageRegisterHandler;
          if (!registerHandler) return;
          Promise.resolve(registerHandler({
            interactionId: registration.interactionId,
            entryPath: registration.entryPath,
            ...(assets === undefined ? {} : { assets }),
          })).then((registered) => {
            send({ type: "tui.page.registered", interactionId: registration.interactionId, entryPath: registered.entryPath });
          }).catch((error) => input.onInputError?.(error));
        }
      }
    });
    created.on("close", () => {
      controller = false;
      if (socket === created) socket = null;
      if (isClosed()) return;
      status = "reconnecting";
      scheduleReconnect();
    });
    created.on("error", () => {
      controller = false;
      if (isClosed()) return;
      status = "reconnecting";
      scheduleReconnect();
    });
  };

  /**
   * The first handshake reuses the URL the claim already paid for; every later
   * one needs a ticket the platform has not expired yet. A refresh failure is a
   * normal offline condition and must fall back to the reconnect backoff.
   */
  const resolveRelayUrl = async (): Promise<string> => {
    if (!input.refreshRelayUrl || !connectedAtLeastOnce) return url.toString();
    const refreshed = await input.refreshRelayUrl();
    let candidate: URL;
    try {
      candidate = new URL(refreshed.relayUrl);
    } catch {
      throw connectorError("internal_connector_offline", "Refreshed relay URL is invalid");
    }
    if (candidate.protocol !== "wss:") throw connectorError("internal_connector_offline", "Relay must use WSS");
    url = candidate;
    return candidate.toString();
  };

  let connectedAtLeastOnce = false;

  const open = async (): Promise<WorkerConnectorSocket> => {
    const connectUrl = await resolveRelayUrl();
    const created = connect({
      url: connectUrl,
      headers: { "x-worker-pool-session": input.workerPoolSessionToken },
    });
    attach(created);
    if (created.readyState === WebSocket.OPEN) {
      status = "online";
      socket = created;
      connectedAtLeastOnce = true;
      send({ type: "execution.hello", protocol: 1, sessionId: input.sessionId, at: input.now().toISOString() });
      flushBuffer();
      return created;
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(connectorError("internal_connector_offline", "Relay handshake timed out"));
      }, initialConnectTimeoutMs);
      timer.unref?.();
      const onOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const onFailure = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(connectorError("internal_connector_offline", "Relay connection is offline"));
      };
      created.on("open", onOpen);
      created.on("error", onFailure);
      created.on("close", onFailure);
    });
    connectedAtLeastOnce = true;
    return created;
  };

  return {
    async start() {
      if (status === "online" || status === "connecting") return;
      status = "connecting";
      try {
        await open();
      } catch (error) {
        if (!isClosed()) scheduleReconnect();
        throw error;
      }
      if (!heartbeatTimer) {
        heartbeatTimer = setInterval(() => { void this.heartbeat(); }, input.heartbeatMs);
        heartbeatTimer.unref?.();
      }
    },
    async heartbeat() {
      send({
        type: "execution.heartbeat",
        sessionId: input.sessionId,
        at: input.now().toISOString(),
      });
    },
    async publish(bytes) {
      if (bytes.byteLength === 0) return;
      if (canSend()) {
        socket?.send(bytes);
        return;
      }
      if (isClosed()) return;
      buffered.push(bytes);
      bufferedBytes += bytes.byteLength;
      trimBuffer();
    },
    async publishPhase(phase) {
      if (!canSend()) return;
      send({
        type: "server.phase",
        phase: {
          phase: phase.phase,
          status: phase.status,
          startedAt: phase.startedAt,
          finishedAt: phase.finishedAt,
          code: phase.code,
          summary: phase.summary,
          attemptNo: input.attemptNo ?? 1,
          leaseGeneration: input.leaseGeneration ?? 1,
        },
      });
    },
    attachInputHandlers(handlers) {
      inputHandlers = handlers;
    },
    attachReplayHandler(handler) {
      replayHandler = handler;
    },
    attachPageProxyHandler(handler) {
      pageProxyHandler = handler;
    },
    attachPageCallbackHandler(handler) {
      pageCallbackHandler = handler;
    },
    attachPageRegisterHandler(handler) {
      pageRegisterHandler = handler;
    },
    /**
     * Publishes a replayed chunk while preserving the live output sequence.
     * Replayed bytes are re-emitted as ordinary output frames so the relay and
     * every other viewer observe one monotonic stream.
     */
    publishReplayChunk(chunk: { sequence: number; bytes: Uint8Array }) {
      if (!canSend() || chunk.bytes.byteLength === 0) return;
      send({
        type: "execution.replayChunk",
        sequence: chunk.sequence,
        bytesBase64: Buffer.from(chunk.bytes).toString("base64"),
      });
    },
    publishReplayState(state: { requestId: string; status: "ready" | "unavailable"; firstSequence?: number; lastSequence?: number }) {
      if (!canSend()) return;
      send({ type: "execution.replayState", ...state });
    },
    publishPageCallback(callback: {
      interactionId: string;
      submissionId: string;
      answers: Record<string, string[]>;
      body: string;
      occurredAt: Date;
    }) {
      send({
        type: "tui.page.callback",
        interactionId: callback.interactionId,
        submissionId: callback.submissionId,
        answers: callback.answers,
        body: callback.body,
        occurredAt: callback.occurredAt.toISOString(),
      });
    },
    publishPageCallbackAck(acknowledgement: {
      interactionId: string;
      submissionId: string;
      accepted: boolean;
      tuiSessionId: string;
    }) {
      send({ type: "tui.page.callbackAck", ...acknowledgement });
    },
    async close() {
      status = "closed";
      controller = false;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      heartbeatTimer = null;
      reconnectTimer = null;
      buffered = [];
      bufferedBytes = 0;
      socket?.close(1000, "worker closed");
      socket = null;
    },
    state() {
      return status;
    },
    bufferedBytes() {
      return bufferedBytes;
    },
  };
}

function connectorError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}
