export const PROXY_WS_MAX_OUTPUT_QUEUE_BYTES = 4 * 1024 * 1024;
export const PROXY_WS_MAX_PAGE_CALLBACK_BYTES = 512 * 1024;
export const PROXY_WS_MAX_FRAME_BYTES = 256 * 1024;

const MAX_JSON_FRAME_BYTES = 8 * 1024 * 1024;
const CREDENTIAL_FIELDS = new Set(["ticket", "grant", "authorization", "cookie", "set-cookie", "x-ht-proxy-ticket"]);

export interface ProxyWebSocketPeer {
  /** Mirrors the browser/ws bufferedAmount so backpressure is measured, not guessed. */
  bufferedAmount: number;
  send(text: string): void;
  close(code: number, reason: string): void;
}

export interface ProxyWebSocketUpstream {
  send(text: string): void;
}

interface ReplayChunk {
  sequence: number;
  text: string;
  bytes: number;
}

export interface GatewayWebSocketBridgeOptions {
  client: ProxyWebSocketPeer;
  upstream: ProxyWebSocketUpstream;
  maxQueueBytes?: number;
  maxCallbackBytes?: number;
  maxFrameBytes?: number;
}

/**
 * Transport-agnostic gateway-side WebSocket bridge. It keeps the relay's frame
 * discipline (bounded output queue, bounded page callback, bounded replay) but
 * does not depend on the `ws` package, so it can be wired to either a
 * hand-rolled upgrade handler or the existing live-relay.
 */
export class GatewayWebSocketBridge {
  readonly #client: ProxyWebSocketPeer;
  #upstream: ProxyWebSocketUpstream;
  readonly #maxQueueBytes: number;
  readonly #maxCallbackBytes: number;
  readonly #maxFrameBytes: number;
  #closed = false;
  #cursor = 0;
  #reconnects = 0;
  #replay: ReplayChunk[] = [];
  #replayBytes = 0;

  constructor(options: GatewayWebSocketBridgeOptions) {
    this.#client = options.client;
    this.#upstream = options.upstream;
    this.#maxQueueBytes = options.maxQueueBytes ?? PROXY_WS_MAX_OUTPUT_QUEUE_BYTES;
    this.#maxCallbackBytes = options.maxCallbackBytes ?? PROXY_WS_MAX_PAGE_CALLBACK_BYTES;
    this.#maxFrameBytes = options.maxFrameBytes ?? PROXY_WS_MAX_FRAME_BYTES;
  }

  state(): {
    closed: boolean;
    cursor: number;
    replayBytes: number;
    replayFrames: number;
    reconnects: number;
  } {
    return {
      closed: this.#closed,
      cursor: this.#cursor,
      replayBytes: this.#replayBytes,
      replayFrames: this.#replay.length,
      reconnects: this.#reconnects,
    };
  }

  /**
   * A new leader (or a reconnected execution socket) replaces the upstream
   * sender but keeps the client, the cursor and the bounded replay window, so a
   * failover never restarts the task the session is attached to.
   */
  attachUpstream(upstream: ProxyWebSocketUpstream): void {
    this.#upstream = upstream;
    this.#reconnects += 1;
  }

  receiveFromClient(text: string): void {
    if (this.#closed) return;
    const frame = this.#parseFrame(text);
    if (!frame) return;
    if (containsCredential(frame)) {
      this.#sendError("proxy_ticket_in_frame", "Proxy frames must not carry ticket or credential material");
      return;
    }
    const type = frame.type;
    if (type === "control.input") {
      const bytes = decodedBytes(frame.data);
      if (bytes < 0 || bytes > this.#maxFrameBytes) {
        this.#sendError("proxy_frame_too_large", "Proxy input frame exceeds the size limit");
        return;
      }
      this.#upstream.send(text);
      return;
    }
    if (type === "control.resize" || type === "control.replay") {
      this.#upstream.send(text);
      return;
    }
    if (type === "tui.page.callback") {
      const payloadBytes = jsonBytes(frame.payload);
      if (payloadBytes > this.#maxCallbackBytes) {
        this.#sendError("proxy_callback_too_large", "Page callback exceeds the size limit");
        return;
      }
      this.#upstream.send(text);
      return;
    }
    this.#sendError("proxy_frame_invalid", "Proxy frame type is not supported");
  }

  receiveFromUpstream(text: string): void {
    if (this.#closed) return;
    const frame = this.#parseFrame(text);
    if (!frame) return;
    const bytes = Buffer.byteLength(text, "utf8");
    if (this.#client.bufferedAmount + bytes > this.#maxQueueBytes) {
      this.#closed = true;
      this.#client.close(1013, "proxy_backpressure");
      return;
    }
    if (frame.type === "server.output") {
      const sequence = typeof frame.sequence === "number" && Number.isSafeInteger(frame.sequence)
        ? frame.sequence
        : -1;
      if (sequence <= this.#cursor) {
        this.#sendError("proxy_sequence_stale", "Proxy output sequence is not monotonic");
        return;
      }
      this.#cursor = sequence;
      const raw = decodedBytes(frame.data);
      this.#client.send(text);
      this.#pushReplay({ sequence, text, bytes: raw < 0 ? 0 : raw });
      return;
    }
    this.#client.send(text);
  }

  /**
   * Re-sends buffered output after a browser reload. A cursor the bounded
   * window can no longer cover is answered with an explicit `unavailable`
   * state instead of a silently truncated stream.
   */
  replayFrom(afterSequence: number): void {
    if (this.#closed) return;
    const first = this.#replay[0];
    if (!first || !Number.isSafeInteger(afterSequence) || afterSequence < 0
      || first.sequence > afterSequence + 1 || afterSequence > this.#cursor) {
      this.#client.send(JSON.stringify({
        type: "server.replay",
        status: "unavailable",
        cursor: this.#cursor,
      }));
      return;
    }
    for (const chunk of this.#replay) {
      if (chunk.sequence <= afterSequence) continue;
      this.#client.send(chunk.text);
    }
  }

  #pushReplay(chunk: ReplayChunk): void {
    this.#replay.push(chunk);
    this.#replayBytes += chunk.bytes;
    while (this.#replayBytes > this.#maxQueueBytes && this.#replay.length > 1) {
      const dropped = this.#replay.shift()!;
      this.#replayBytes -= dropped.bytes;
    }
  }

  #sendError(code: string, message: string): void {
    this.#client.send(JSON.stringify({ type: "server.error", code, message }));
  }

  #parseFrame(text: string): Record<string, unknown> | null {
    if (Buffer.byteLength(text, "utf8") > MAX_JSON_FRAME_BYTES) {
      this.#sendError("proxy_frame_too_large", "Proxy frame exceeds the size limit");
      return null;
    }
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        this.#sendError("proxy_frame_invalid", "Proxy frame must be an object");
        return null;
      }
      return parsed as Record<string, unknown>;
    } catch {
      this.#sendError("proxy_frame_invalid", "Proxy frame is not valid JSON");
      return null;
    }
  }
}

function decodedBytes(value: unknown): number {
  if (typeof value !== "string" || value.length === 0) return -1;
  try {
    return Buffer.from(value, "base64").byteLength;
  } catch {
    return -1;
  }
}

function jsonBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function containsCredential(frame: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(frame)) {
    if (CREDENTIAL_FIELDS.has(key.toLowerCase())) return true;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      if (containsCredential(value as Record<string, unknown>)) return true;
    }
  }
  return false;
}
