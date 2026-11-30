export const MAX_OUTPUT_QUEUE_BYTES = 4 * 1024 * 1024;
export const MAX_PHASE_FRAME_BYTES = 16 * 1024;
export const MAX_PAGE_PROXY_BODY_BYTES = 512 * 1024;
export const MAX_PAGE_CALLBACK_BYTES = 512 * 1024;

const MAX_PHASE_TEXT_LENGTH = 64;
const MAX_PHASE_SUMMARY_LENGTH = 512;

const PHASE_STATUSES = new Set(["pending", "running", "succeeded", "failed", "skipped"]);

export interface RelayPhaseFrame {
  phase: string;
  status: "pending" | "running" | "succeeded" | "failed" | "skipped";
  startedAt: string;
  finishedAt: string | null;
  code: string | null;
  summary: string | null;
  attemptNo: number;
  leaseGeneration: number;
}

const PHASE_FRAME_KEYS = new Set([
  "phase",
  "status",
  "startedAt",
  "finishedAt",
  "code",
  "summary",
  "attemptNo",
  "leaseGeneration",
]);

/**
 * Phase frames are display-only. Anything that could carry terminal control
 * bytes, credentials or a full repository URL is rejected here rather than
 * being forwarded to a browser.
 */
export function parseRelayPhaseFrame(value: unknown): RelayPhaseFrame {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw relayError("live_session_invalid", "Phase frame must be an object");
  }
  const candidate = value as Record<string, unknown>;
  for (const key of Object.keys(candidate)) {
    if (!PHASE_FRAME_KEYS.has(key)) throw relayError("live_session_invalid", "Phase frame contains unknown fields");
  }
  const phase = boundedPhaseText(candidate.phase, MAX_PHASE_TEXT_LENGTH, "Phase name");
  const status = candidate.status;
  if (typeof status !== "string" || !PHASE_STATUSES.has(status)) {
    throw relayError("live_session_invalid", "Phase status is invalid");
  }
  const startedAt = isoInstant(candidate.startedAt, "Phase start");
  const finishedAt = candidate.finishedAt === null ? null : isoInstant(candidate.finishedAt, "Phase finish");
  const code = candidate.code === null ? null : boundedPhaseText(candidate.code, MAX_PHASE_TEXT_LENGTH, "Phase code");
  const summary = candidate.summary === null
    ? null
    : boundedPhaseText(candidate.summary, MAX_PHASE_SUMMARY_LENGTH, "Phase summary");
  const attemptNo = positiveInteger(candidate.attemptNo, "Phase attempt number");
  const leaseGeneration = positiveInteger(candidate.leaseGeneration, "Phase lease generation");
  const frame: RelayPhaseFrame = {
    phase,
    status: status as RelayPhaseFrame["status"],
    startedAt,
    finishedAt,
    code,
    summary,
    attemptNo,
    leaseGeneration,
  };
  if (new TextEncoder().encode(JSON.stringify(frame)).byteLength > MAX_PHASE_FRAME_BYTES) {
    throw relayError("live_session_invalid", "Phase frame exceeds the size limit");
  }
  return frame;
}

function boundedPhaseText(value: unknown, maxLength: number, label: string): string {
  if (typeof value !== "string") throw relayError("live_session_invalid", `${label} is invalid`);
  const text = value.trim();
  if (!text || text.length > maxLength) throw relayError("live_session_invalid", `${label} is invalid`);
  if (/[\u0000-\u001F\u007F-\u009F]/u.test(text)) {
    throw relayError("live_session_invalid", `${label} contains control characters`);
  }
  if (/\u001B\[[0-9;]*[A-Za-z]/u.test(text)) {
    throw relayError("live_session_invalid", `${label} contains ANSI escapes`);
  }
  if (/(?:bearer|token|password|passwd|secret|api[_-]?key|authorization)\s*[:=]\s*\S+/iu.test(text)) {
    throw relayError("live_session_invalid", `${label} contains a credential`);
  }
  if (/[a-z][a-z0-9+.-]*:\/\/[^\s]*[?&][^\s=]+=/iu.test(text)) {
    throw relayError("live_session_invalid", `${label} contains a URL query string`);
  }
  if (/[a-z][a-z0-9+.-]*:\/\/[^/\s]*@/iu.test(text)) {
    throw relayError("live_session_invalid", `${label} contains URL credentials`);
  }
  return text;
}

function isoInstant(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw relayError("live_session_invalid", `${label} is invalid`);
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw relayError("live_session_invalid", `${label} is invalid`);
  return value;
}

function positiveInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw relayError("live_session_invalid", `${label} is invalid`);
  }
  return Number(value);
}

export interface RelayProxyRequestFrame {
  requestId: string;
  interactionId: string;
  method: "GET" | "HEAD";
  path: string;
  /**
   * Entry the platform registered for this interaction. The Worker serves only
   * files inside its own workspace, but it cannot guess which one the member is
   * asking for, so the first fetch has to carry it.
   */
  entryPath?: string;
  headers: Record<string, string>;
}

export interface RelayPageCallbackFrame {
  interactionId: string;
  submissionId: string;
  answers: Record<string, string[]>;
  body: string;
  occurredAt: string;
}

export interface RelayPageCallbackAcknowledgement {
  interactionId: string;
  submissionId: string;
  accepted: boolean;
  tuiSessionId: string;
}

const PROXY_REQUEST_KEYS = new Set(["requestId", "interactionId", "method", "path", "entryPath", "headers"]);
const PAGE_CALLBACK_KEYS = new Set(["interactionId", "submissionId", "answers", "body", "occurredAt"]);

export function parseProxyRequestFrame(value: unknown): RelayProxyRequestFrame {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw relayError("live_session_invalid", "Proxy request must be an object");
  }
  const candidate = value as Record<string, unknown>;
  for (const key of Object.keys(candidate)) {
    if (!PROXY_REQUEST_KEYS.has(key)) throw relayError("live_session_invalid", "Proxy request contains unknown fields");
  }
  const requestId = boundedPhaseText(candidate.requestId, 128, "Proxy request id");
  const interactionId = boundedPhaseText(candidate.interactionId, 128, "Proxy interaction id");
  const method = candidate.method;
  if (method !== "GET" && method !== "HEAD") {
    throw relayError("live_session_invalid", "Proxy request method is invalid");
  }
  const path = candidate.path;
  if (typeof path !== "string" || !path.startsWith("/") || path.includes("..") || /[\u0000-\u001F\u007F]/u.test(path)) {
    throw relayError("live_session_invalid", "Proxy request path is invalid");
  }
  const headers = candidate.headers;
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
    throw relayError("live_session_invalid", "Proxy request headers are invalid");
  }
  const normalizedHeaders: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(headers as Record<string, unknown>)) {
    if (!/^[a-z0-9-]{1,128}$/iu.test(name) || typeof headerValue !== "string" || headerValue.length > 1_024) {
      throw relayError("live_session_invalid", "Proxy request header is invalid");
    }
    normalizedHeaders[name.toLowerCase()] = headerValue;
  }
  const entryPath = candidate.entryPath;
  let normalizedEntryPath: string | undefined;
  if (entryPath !== undefined) {
    // Mirrors the Worker's registry rules: a relative, HTML-only entry with no
    // traversal. Anything else is rejected before it reaches the workspace.
    if (
      typeof entryPath !== "string"
      || entryPath.length === 0
      || entryPath.length > 512
      || entryPath.startsWith("/")
      || entryPath.includes("..")
      || entryPath.includes("\\")
      || /[\u0000-\u001F\u007F]/u.test(entryPath)
      || !/\.html?$/iu.test(entryPath)
    ) {
      throw relayError("live_session_invalid", "Proxy entry path is invalid");
    }
    normalizedEntryPath = entryPath;
  }
  return {
    requestId,
    interactionId,
    method,
    path,
    ...(normalizedEntryPath === undefined ? {} : { entryPath: normalizedEntryPath }),
    headers: normalizedHeaders,
  };
}

/**
 * Human page answers are bounded before they reach the TUI. The platform may
 * forward them, but a runaway form or a hostile client must not be able to push
 * an unbounded payload through the relay into the waiting execution process.
 */
export function parsePageCallbackFrame(value: unknown): RelayPageCallbackFrame {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw relayError("live_session_invalid", "Page callback must be an object");
  }
  const candidate = value as Record<string, unknown>;
  for (const key of Object.keys(candidate)) {
    if (!PAGE_CALLBACK_KEYS.has(key)) throw relayError("live_session_invalid", "Page callback contains unknown fields");
  }
  const interactionId = boundedPhaseText(candidate.interactionId, 191, "Page callback interaction");
  const submissionId = boundedPhaseText(candidate.submissionId, 191, "Page callback submission");
  const occurredAt = isoInstant(candidate.occurredAt, "Page callback time");
  const body = typeof candidate.body === "string" ? candidate.body : null;
  if (body === null || Buffer.byteLength(body, "utf8") > MAX_PAGE_CALLBACK_BYTES) {
    throw relayError("live_session_backpressure", "Page callback body exceeds the size limit");
  }
  const answers = candidate.answers;
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    throw relayError("live_session_invalid", "Page callback answers are invalid");
  }
  const normalizedAnswers: Record<string, string[]> = {};
  for (const [key, entries] of Object.entries(answers as Record<string, unknown>)) {
    if (!Array.isArray(entries) || entries.length > 100) {
      throw relayError("live_session_invalid", "Page callback answers are invalid");
    }
    normalizedAnswers[key] = entries.map((entry) => boundedPhaseText(entry, 2_000, "Page callback answer"));
  }
  const frame: RelayPageCallbackFrame = {
    interactionId,
    submissionId,
    answers: normalizedAnswers,
    body,
    occurredAt,
  };
  if (Buffer.byteLength(JSON.stringify(frame), "utf8") > MAX_PAGE_CALLBACK_BYTES) {
    throw relayError("live_session_backpressure", "Page callback exceeds the size limit");
  }
  return frame;
}

export type RelayControlState = "viewer" | "controller" | "detached";

export interface RelayViewer {
  connectionId: string;
  lastSequence: number;
  queuedBytes: number;
  /** Viewer-scoped connections may never claim control, write input or resize. */
  readOnly: boolean;
  send(chunk: { sequence: number; bytes: Uint8Array }): void;
  /**
   * Control-plane frames must remain text so a browser can never mistake a
   * JSON status update for terminal bytes.
   */
  sendText?(text: string): void;
  disconnect(reason: "backpressure"): void;
}

export interface RelaySession {
  sessionId: string;
  executionConnectionId: string | null;
  controllerConnectionId: string | null;
  viewers: Map<string, RelayViewer>;
  firstSequence: number;
  lastSequence: number;
  sendInput: ((bytes: Uint8Array) => void) | null;
  sendResize: ((size: { rows: number; cols: number }) => void) | null;
  /** Last geometry reported by the controller, replayed to late execution sockets. */
  lastSize: { rows: number; cols: number } | null;
  sendControl: ((state: "claimed" | "released") => void) | null;
  /** Asks the execution side to serve history from its own journal. */
  sendReplay: ((request: { requestId: string; afterSequence: number }) => void) | null;
  /** Forwards one allowlisted page proxy request to the execution side. */
  sendPageProxy: ((request: RelayProxyRequestFrame) => void) | null;
  /** Delivers one human submission to the waiting TUI. */
  sendPageCallback: ((callback: RelayPageCallbackFrame) => void) | null;
  /**
   * Replay responses are addressed to the viewer that asked for them and never
   * consume the live output sequence, so a late viewer cannot disturb the
   * monotonic stream every other viewer is already following.
   */
  pendingReplay: Map<string, string>;
  /** Maps one proxy request back to the viewer that initiated it. */
  pendingPageProxy: Map<string, string>;
  /** Acknowledges a delivered TUI callback to the connection that submitted it. */
  sendPageCallbackAck: ((callback: RelayPageCallbackAcknowledgement) => void) | null;
  /**
   * Bounded in-memory tail of recent output. A viewer that attaches after the
   * TUI has already started must receive this, otherwise the terminal stays
   * blank while the relay still reports the target online.
   */
  replay: Array<{ sequence: number; bytes: Uint8Array }>;
  replayBytes: number;
  /** Latest phase is display-only and never consumes an output sequence. */
  latestPhase: RelayPhaseFrame | null;
}

export class LiveRelayRouter {
  readonly #sessions = new Map<string, RelaySession>();

  registerSession(input: { sessionId: string; firstSequence: number; lastSequence: number }): RelaySession {
    const session: RelaySession = {
      sessionId: input.sessionId,
      executionConnectionId: null,
      controllerConnectionId: null,
      viewers: new Map(),
      firstSequence: input.firstSequence,
      lastSequence: input.lastSequence,
      sendInput: null,
      sendResize: null,
      lastSize: null,
      sendControl: null,
      sendReplay: null,
      sendPageProxy: null,
      sendPageCallback: null,
      pendingReplay: new Map(),
      pendingPageProxy: new Map(),
      sendPageCallbackAck: null,
      replay: [],
      replayBytes: 0,
      latestPhase: null,
    };
    this.#sessions.set(input.sessionId, session);
    return session;
  }

  attachViewer(input: {
    sessionId: string;
    connectionId: string;
    lastSequence: number;
    readOnly?: boolean;
    send: RelayViewer["send"];
    sendText?: RelayViewer["sendText"];
    disconnect: RelayViewer["disconnect"];
  }): RelayViewer {
    const session = this.#requireSession(input.sessionId);
    const viewer: RelayViewer = {
      connectionId: input.connectionId,
      lastSequence: input.lastSequence,
      queuedBytes: 0,
      readOnly: input.readOnly ?? false,
      send: input.send,
      ...(input.sendText ? { sendText: input.sendText } : {}),
      disconnect: input.disconnect,
    };
    session.viewers.set(input.connectionId, viewer);
    // Replay before returning so the caller installs the live route only after
    // the backlog is queued; otherwise the gap between attach and first live
    // frame would be dropped.
    this.#replayTo(session, viewer);
    if (session.latestPhase) this.#sendPhase(session, viewer, session.latestPhase);
    return viewer;
  }

  #sendPhase(session: RelaySession, viewer: RelayViewer, phase: RelayPhaseFrame): void {
    const text = JSON.stringify({ type: "server.phase", ...phase });
    if (viewer.sendText) viewer.sendText(text);
    else viewer.send({ sequence: session.lastSequence, bytes: new TextEncoder().encode(text) });
  }

  #replayTo(session: RelaySession, viewer: RelayViewer): void {
    if (viewer.lastSequence >= session.lastSequence) return;
    for (const chunk of session.replay) {
      if (chunk.sequence <= viewer.lastSequence) continue;
      if (viewer.queuedBytes + chunk.bytes.byteLength > MAX_OUTPUT_QUEUE_BYTES) {
        // A viewer that cannot absorb the backlog is dropped rather than
        // silently shown a partial, misleading terminal history.
        viewer.disconnect("backpressure");
        session.viewers.delete(viewer.connectionId);
        return;
      }
      viewer.queuedBytes += chunk.bytes.byteLength;
      viewer.lastSequence = chunk.sequence;
      viewer.send(chunk);
    }
  }

  registerExecution(input: { sessionId: string; connectionId: string; firstSequence: number; lastSequence: number }): RelaySession {
    // Reuse the existing route so a Worker reconnect keeps the replay buffer
    // and output sequence instead of starting from an empty terminal.
    const session = this.#sessions.get(input.sessionId) ?? this.registerSession(input);
    session.executionConnectionId = input.connectionId;
    return session;
  }

  detachViewer(sessionId: string, connectionId: string): void {
    const session = this.#sessions.get(sessionId);
    if (!session) return;
    session.viewers.delete(connectionId);
    if (session.controllerConnectionId === connectionId) session.controllerConnectionId = null;
  }

  detachExecution(sessionId: string, connectionId: string): void {
    const session = this.#sessions.get(sessionId);
    if (!session || session.executionConnectionId !== connectionId) return;
    this.#publishControlState(session, { targetOnline: false });
    // 挂起的页面代理请求再也不会有人回应：给等待中的 viewer 回一条稳定的
    // 离线响应并清掉关联，而不是让浏览器悬到自己的超时。
    for (const [requestId, viewerConnectionId] of session.pendingPageProxy) {
      const viewer = session.viewers.get(viewerConnectionId);
      viewer?.sendText?.(JSON.stringify({
        type: "server.pageProxyResponse",
        requestId,
        status: 503,
        contentType: null,
        bodyBase64: "",
        checksum: "",
        errorCode: "proxy_target_offline",
      }));
    }
    session.pendingPageProxy.clear();
    // Keep the route (and therefore the replay buffer plus the last sequence)
    // while the Worker reconnects. Deleting it here discarded the only copy of
    // the terminal history, so a short execution restart made every later
    // viewer render a blank terminal even though the TUI kept streaming.
    session.executionConnectionId = null;
    session.sendInput = null;
    session.sendResize = null;
    session.sendControl = null;
  }

  publishState(sessionId: string, state: { targetOnline: boolean }): void {
    const session = this.#sessions.get(sessionId);
    if (!session) return;
    this.#publishControlState(session, state);
  }

  #publishControlState(session: RelaySession, state: { targetOnline: boolean }): void {
    const text = JSON.stringify({ type: "server.state", ...state });
    const bytes = new TextEncoder().encode(text);
    for (const viewer of session.viewers.values()) {
      if (viewer.sendText) viewer.sendText(text);
      else viewer.send({ sequence: session.lastSequence, bytes });
    }
  }

  claimControl(sessionId: string, connectionId: string): RelayControlState {
    const session = this.#requireSession(sessionId);
    const viewer = session.viewers.get(connectionId);
    if (!viewer || viewer.readOnly) throw relayError("live_session_control_conflict", "Connection is not allowed to claim control");
    session.controllerConnectionId = connectionId;
    session.sendControl?.("claimed");
    return "controller";
  }

  releaseControl(sessionId: string, connectionId: string): RelayControlState {
    const session = this.#requireSession(sessionId);
    if (session.controllerConnectionId === connectionId) {
      session.controllerConnectionId = null;
      session.sendControl?.("released");
    }
    return "viewer";
  }

  writeInput(sessionId: string, connectionId: string, bytes: Uint8Array): void {
    const session = this.#requireSession(sessionId);
    if (session.controllerConnectionId !== connectionId) {
      throw relayError("live_session_control_conflict", "Controller lease is required");
    }
    if (bytes.length > 256 * 1024) throw relayError("live_session_backpressure", "Input frame exceeds the limit");
    session.sendInput?.(bytes);
  }

  attachInputSender(sessionId: string, send: ((bytes: Uint8Array) => void) | null): void {
    const session = this.#requireSession(sessionId);
    session.sendInput = send;
  }

  resizeTerminal(sessionId: string, connectionId: string, size: { rows: number; cols: number }): void {
    const session = this.#requireSession(sessionId);
    if (session.controllerConnectionId !== connectionId) {
      throw relayError("live_session_control_conflict", "Controller lease is required");
    }
    if (!Number.isSafeInteger(size.rows) || size.rows < 1 || size.rows > 500
      || !Number.isSafeInteger(size.cols) || size.cols < 1 || size.cols > 1_000) {
      throw relayError("live_session_invalid", "Terminal size is invalid");
    }
    session.sendResize?.(size);
    session.lastSize = size;
  }

  attachResizeSender(sessionId: string, send: ((size: { rows: number; cols: number }) => void) | null): void {
    const session = this.#requireSession(sessionId);
    session.sendResize = send;
  }

  attachControlSender(sessionId: string, send: ((state: "claimed" | "released") => void) | null): void {
    const session = this.#requireSession(sessionId);
    session.sendControl = send;
  }

  attachReplaySender(
    sessionId: string,
    send: ((request: { requestId: string; afterSequence: number }) => void) | null,
  ): void {
    const session = this.#requireSession(sessionId);
    session.sendReplay = send;
  }

  attachPageProxySender(sessionId: string, send: ((request: RelayProxyRequestFrame) => void) | null): void {
    const session = this.#requireSession(sessionId);
    session.sendPageProxy = send;
  }

  attachPageCallbackSender(sessionId: string, send: ((callback: RelayPageCallbackFrame) => void) | null): void {
    const session = this.#requireSession(sessionId);
    session.sendPageCallback = send;
  }

  attachPageCallbackAckSender(
    sessionId: string,
    send: ((acknowledgement: RelayPageCallbackAcknowledgement) => void) | null,
  ): void {
    const session = this.#requireSession(sessionId);
    session.sendPageCallbackAck = send;
  }

  requestPageProxy(input: {
    sessionId: string;
    connectionId: string;
    requestId: string;
    interactionId: string;
    method: "GET" | "HEAD";
    path: string;
    entryPath?: string;
    headers: Record<string, string>;
  }): boolean {
    const session = this.#requireSession(input.sessionId);
    if (!session.viewers.has(input.connectionId)) return false;
    const frame = parseProxyRequestFrame({
      requestId: input.requestId,
      interactionId: input.interactionId,
      method: input.method,
      path: input.path,
      ...(input.entryPath === undefined ? {} : { entryPath: input.entryPath }),
      headers: input.headers,
    });
    if (session.sendPageProxy === null) {
      // No execution side to ask. Answer immediately with a retryable error
      // instead of parking the request until the browser gives up: a Worker
      // restart is exactly when members click the link.
      session.viewers.get(input.connectionId)?.sendText?.(JSON.stringify({
        type: "server.pageProxyResponse",
        requestId: frame.requestId,
        status: 503,
        contentType: null,
        bodyBase64: "",
        checksum: "",
        errorCode: "proxy_target_offline",
      }));
      return false;
    }
    session.pendingPageProxy.set(frame.requestId, input.connectionId);
    session.sendPageProxy(frame);
    return true;
  }

  routePageProxyResponse(sessionId: string, input: {
    requestId: string;
    status: number;
    contentType: string | null;
    bodyBase64: string;
    checksum: string;
  }): void {
    const session = this.#sessions.get(sessionId);
    if (!session) return;
    if (!Number.isInteger(input.status) || input.status < 100 || input.status > 599) {
      throw relayError("live_session_invalid", "Page proxy response status is invalid");
    }
    if (input.contentType !== null && (typeof input.contentType !== "string" || input.contentType.length > 191)) {
      throw relayError("live_session_invalid", "Page proxy response content type is invalid");
    }
    const decoded = Buffer.from(input.bodyBase64, "base64");
    if (decoded.byteLength > MAX_PAGE_PROXY_BODY_BYTES) {
      throw relayError("live_session_backpressure", "Page proxy response exceeds the size limit");
    }
    const connectionId = session.pendingPageProxy.get(input.requestId);
    if (!connectionId) return;
    session.pendingPageProxy.delete(input.requestId);
    const viewer = session.viewers.get(connectionId);
    if (!viewer?.sendText) return;
    viewer.sendText(JSON.stringify({
      type: "server.pageProxyResponse",
      requestId: input.requestId,
      status: input.status,
      contentType: input.contentType,
      bodyBase64: input.bodyBase64,
      checksum: input.checksum,
    }));
  }

  publishPageCallback(sessionId: string, callback: RelayPageCallbackFrame): boolean {
    const frame = parsePageCallbackFrame(callback);
    const session = this.#sessions.get(sessionId);
    if (!session?.sendPageCallback) return false;
    session.sendPageCallback({ type: "tui.page.callback", ...frame } as RelayPageCallbackFrame & { type: string });
    return true;
  }

  publishPageCallbackAcknowledgement(
    sessionId: string,
    acknowledgement: RelayPageCallbackAcknowledgement,
  ): boolean {
    const session = this.#sessions.get(sessionId);
    if (!session?.sendPageCallbackAck) return false;
    session.sendPageCallbackAck(acknowledgement);
    return true;
  }

  /**
   * Records that a viewer wants history before the relay's bounded window and
   * forwards the request to the execution side, which owns the journal.
   */
  requestReplay(input: {
    sessionId: string;
    connectionId: string;
    requestId: string;
    afterSequence: number;
  }): boolean {
    const session = this.#requireSession(input.sessionId);
    if (!session.viewers.has(input.connectionId) || !session.sendReplay) return false;
    session.pendingReplay.set(input.requestId, input.connectionId);
    session.sendReplay({ requestId: input.requestId, afterSequence: input.afterSequence });
    return true;
  }

  routeReplayChunk(sessionId: string, input: { requestId: string; sequence: number; bytes: Uint8Array }): void {
    const session = this.#sessions.get(sessionId);
    if (!session) return;
    const connectionId = session.pendingReplay.get(input.requestId);
    if (!connectionId) return;
    const viewer = session.viewers.get(connectionId);
    if (!viewer) {
      session.pendingReplay.delete(input.requestId);
      return;
    }
    viewer.send({ sequence: input.sequence, bytes: input.bytes });
  }

  routeReplayState(
    sessionId: string,
    input: { requestId: string; status: "ready" | "unavailable"; firstSequence?: number; lastSequence?: number },
  ): void {
    const session = this.#sessions.get(sessionId);
    if (!session) return;
    const connectionId = session.pendingReplay.get(input.requestId);
    session.pendingReplay.delete(input.requestId);
    if (!connectionId) return;
    const viewer = session.viewers.get(connectionId);
    if (!viewer?.sendText) return;
    viewer.sendText(JSON.stringify({ type: "server.replay", ...input }));
  }

  publishOutput(sessionId: string, chunk: { sequence: number; bytes: Uint8Array }): void {
    const session = this.#requireSession(sessionId);
    if (chunk.sequence <= session.lastSequence) return;
    if (chunk.sequence !== session.lastSequence + 1) {
      throw relayError("replay_unavailable", "Output sequence is discontinuous");
    }
    session.lastSequence = chunk.sequence;
    session.replay.push({ sequence: chunk.sequence, bytes: chunk.bytes });
    session.replayBytes += chunk.bytes.byteLength;
    while (session.replayBytes > MAX_OUTPUT_QUEUE_BYTES && session.replay.length > 1) {
      session.replayBytes -= session.replay.shift()!.bytes.byteLength;
    }
    for (const viewer of [...session.viewers.values()]) {
      if (viewer.lastSequence >= chunk.sequence) continue;
      if (viewer.queuedBytes + chunk.bytes.byteLength > MAX_OUTPUT_QUEUE_BYTES) {
        viewer.disconnect("backpressure");
        session.viewers.delete(viewer.connectionId);
        continue;
      }
      viewer.queuedBytes += chunk.bytes.byteLength;
      viewer.lastSequence = chunk.sequence;
      viewer.send(chunk);
    }
  }

  publishPhase(sessionId: string, value: unknown): RelayPhaseFrame {
    const session = this.#requireSession(sessionId);
    const phase = parseRelayPhaseFrame(value);
    session.latestPhase = phase;
    for (const viewer of session.viewers.values()) this.#sendPhase(session, viewer, phase);
    return phase;
  }

  latestPhase(sessionId: string): RelayPhaseFrame | null {
    return this.session(sessionId)?.latestPhase ?? null;
  }

  dropSession(sessionId: string): void {
    this.#sessions.delete(sessionId);
  }

  session(sessionId: string): RelaySession | null {
    return this.#sessions.get(sessionId) ?? null;
  }

  #requireSession(sessionId: string): RelaySession {
    const session = this.#sessions.get(sessionId);
    if (!session) throw relayError("live_session_not_found", "Live session was not found");
    return session;
  }
}

export function relayError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}
