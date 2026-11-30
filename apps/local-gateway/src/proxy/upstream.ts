import { normalizeLaunchPath } from "../settings/launch-ticket";

export const DEFAULT_MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 30_000;

/**
 * Only headers that describe the representation may cross the gateway. The
 * platform session cookie, the one-time proxy ticket and any Authorization
 * header are deliberately absent: the gateway mints its own loopback session
 * after consuming the ticket.
 */
const REQUEST_HEADER_ALLOWLIST = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "content-type",
  "content-length",
  "range",
  "if-match",
  "if-none-match",
  "if-modified-since",
  "if-unmodified-since",
  "x-request-id",
]);

/**
 * Upstream `Set-Cookie` (the loopback management session) and redirect
 * `Location` values (which could carry the proxy ticket) never reach the
 * browser. Everything else that is safe to render is passed through.
 */
const RESPONSE_HEADER_ALLOWLIST = new Set([
  "accept-ranges",
  "cache-control",
  "content-disposition",
  "content-encoding",
  "content-length",
  "content-range",
  "content-type",
  "etag",
  "last-modified",
  "location",
  "vary",
  "x-request-id",
]);

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export class ProxyUpstreamError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 502) {
    super(message);
    this.name = "ProxyUpstreamError";
    this.code = code;
    this.status = status;
  }
}

export interface ProxyUpstreamOptions {
  baseUrl: string;
  maxUploadBytes?: number;
  maxDownloadBytes?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface ProxyUpstreamInput {
  request: Request;
  path: string;
  extraHeaders?: Record<string, string>;
}

export async function proxyUpstreamRequest(
  input: ProxyUpstreamInput,
  options: ProxyUpstreamOptions,
): Promise<Response> {
  const path = safeUpstreamPath(input.path);
  const maxUploadBytes = options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  const maxDownloadBytes = options.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
  const fetchImpl = options.fetchImpl ?? fetch;

  let url: URL;
  try {
    url = new URL(path, options.baseUrl);
  } catch {
    throw new ProxyUpstreamError("proxy_path_invalid", "Proxy path is invalid", 400);
  }
  if (url.origin !== new URL(options.baseUrl).origin) {
    throw new ProxyUpstreamError("proxy_path_invalid", "Proxy path must stay on the gateway origin", 400);
  }

  const headers = new Headers();
  for (const [name, value] of input.request.headers) {
    const lowered = name.toLowerCase();
    if (REQUEST_HEADER_ALLOWLIST.has(lowered)) headers.set(lowered, value);
  }
  for (const [name, value] of Object.entries(input.extraHeaders ?? {})) {
    if (!HOP_BY_HOP.has(name.toLowerCase())) headers.set(name, value);
  }

  const method = input.request.method.toUpperCase();
  const declaredLength = Number(input.request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxUploadBytes) {
    throw new ProxyUpstreamError("proxy_upload_too_large", "Proxy upload exceeds the size limit", 413);
  }

  let uploadExceeded = false;
  const body = input.request.body === null
    ? undefined
    : limitUpload(input.request.body, maxUploadBytes, () => {
        uploadExceeded = true;
      });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS);
  timeout.unref?.();

  let upstream: Response;
  try {
    const init: RequestInit & { duplex?: "half" } = {
      method,
      headers,
      redirect: "manual",
      signal: controller.signal,
      ...(body === undefined ? {} : { body, duplex: "half" as const }),
    };
    upstream = await fetchImpl(url, init);
  } catch {
    if (uploadExceeded) {
      throw new ProxyUpstreamError("proxy_upload_too_large", "Proxy upload exceeds the size limit", 413);
    }
    throw new ProxyUpstreamError("proxy_upstream_unavailable", "Gateway upstream is unavailable", 503);
  } finally {
    clearTimeout(timeout);
  }

  const responseHeaders = new Headers();
  for (const [name, value] of upstream.headers) {
    const lowered = name.toLowerCase();
    if (!RESPONSE_HEADER_ALLOWLIST.has(lowered)) continue;
    if (lowered === "location" && carriesCredential(value)) continue;
    responseHeaders.set(lowered, value);
  }
  responseHeaders.set("cache-control", "no-store");
  responseHeaders.delete("set-cookie");

  const declaredDownload = Number(upstream.headers.get("content-length"));
  if (Number.isFinite(declaredDownload) && declaredDownload > maxDownloadBytes) {
    return Response.json({
      ok: false,
      errorCode: "proxy_download_too_large",
      message: "Proxy download exceeds the size limit",
    }, { status: 502, headers: { "cache-control": "no-store" } });
  }

  const responseBody = upstream.body === null
    ? null
    : limitDownload(upstream.body, maxDownloadBytes);
  return new Response(responseBody, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}

function safeUpstreamPath(value: string): string {
  try {
    return normalizeLaunchPath(value);
  } catch {
    throw new ProxyUpstreamError("proxy_path_invalid", "Proxy path is invalid", 400);
  }
}

function carriesCredential(value: string): boolean {
  const lowered = value.toLowerCase();
  if (lowered.includes("htlt.") || lowered.includes("ticket=") || lowered.includes("token=") || lowered.includes("grant=")) {
    return true;
  }
  try {
    const url = new URL(value, "http://gateway.local");
    if (url.username || url.password) return true;
    for (const name of url.searchParams.keys()) {
      if (["ticket", "token", "grant", "authorization", "cookie"].includes(name.toLowerCase())) return true;
    }
  } catch {
    return true;
  }
  return false;
}

function limitUpload(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  onExceed: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let total = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        onExceed();
        controller.error(new ProxyUpstreamError(
          "proxy_upload_too_large",
          "Proxy upload exceeds the size limit",
          413,
        ));
        return;
      }
      controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

function limitDownload(body: ReadableStream<Uint8Array>, maxBytes: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let total = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        controller.error(new ProxyUpstreamError(
          "proxy_download_too_large",
          "Proxy download exceeds the size limit",
          502,
        ));
        return;
      }
      controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}
