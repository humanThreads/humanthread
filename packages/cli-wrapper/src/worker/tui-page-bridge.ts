import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFile, realpath } from "node:fs/promises";
import { extname, relative, resolve, sep } from "node:path";

const MAX_PAGE_BYTES = 512 * 1024;
const HTML_MIME = "text/html; charset=utf-8";
const TEXT_MIME_TYPES = new Map<string, string>([
  [".html", HTML_MIME],
  [".htm", HTML_MIME],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".txt", "text/plain; charset=utf-8"],
]);
const IMAGE_MIME_TYPES = new Map<string, string>([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".svg", "image/svg+xml"],
]);
const MIME_BY_EXTENSION = new Map([...TEXT_MIME_TYPES, ...IMAGE_MIME_TYPES]);
const ALLOWED_ACCEPT = new Set([
  "text/html",
  "text/css",
  "text/javascript",
  "application/json",
  "text/plain",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
]);

export interface WorkerProxyRequest {
  requestId: string;
  method: "GET" | "HEAD" | "POST";
  path: string;
  headers: Record<string, string>;
}

export interface WorkerProxyResponse {
  status: number;
  contentType: string | null;
  bodyBase64: string;
  checksum: string;
  cacheControl: string;
  vary: string;
}

export interface WorkerPageCallback {
  submissionId: string;
  answers: Record<string, string[]>;
  body: string;
  occurredAt: Date;
}

export interface WorkerTuiPageBridge {
  register(input: { entryPath: string; assets: readonly string[] }): Promise<{ entryPath: string }>;
  handleProxyRequest(request: WorkerProxyRequest): Promise<WorkerProxyResponse>;
  waitForCallback(): Promise<WorkerPageCallback>;
  acknowledgeCallback(submissionId: string): void;
  deliverCallback(callback: WorkerPageCallback): { accepted: boolean; duplicate: boolean };
  address(): { address: string; family: string; port: number } | null;
  close(): Promise<void>;
}

function bridgeError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function normalizePath(value: string): string {
  const normalized = value.replaceAll("\\", "/").replace(/^\/+/u, "");
  if (!normalized || normalized.includes("\0")) {
    throw bridgeError("tui_page_path_invalid", "TUI page path is invalid");
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw bridgeError("tui_page_path_invalid", "TUI page path is invalid");
  }
  return segments.join("/");
}

function mimeType(path: string): string | null {
  return MIME_BY_EXTENSION.get(extname(path).toLowerCase()) ?? null;
}

/**
 * The member's browser advertises what it can render, not what this bridge must
 * serve; the platform client literally sends "image/*". An entry is therefore
 * acceptable when it is exactly allowed, a full wildcard, or a subtype
 * wildcard over a type the proxy already carries. Anything else (for example
 * application/zip) still fails closed.
 */
function isAllowedAccept(value: string | undefined): boolean {
  if (!value) return true;
  return value
    .split(",")
    .map((entry) => entry.split(";")[0]!.trim().toLowerCase())
    .every((entry) => {
      if (entry === "*/*" || ALLOWED_ACCEPT.has(entry)) return true;
      if (!entry.endsWith("/*")) return false;
      const type = entry.slice(0, -2);
      return [...ALLOWED_ACCEPT].some((allowed) => allowed.startsWith(`${type}/`));
    });
}

async function assertContained(root: string, candidate: string): Promise<void> {
  const rootReal = await realpath(root);
  const candidateReal = await realpath(candidate);
  const relation = relative(rootReal, candidateReal);
  if (!relation || relation.startsWith(`..${sep}`) || relation === "..") {
    throw bridgeError("tui_page_path_invalid", "TUI page path escapes the interaction root");
  }
}

export function createWorkerTuiPageBridge(input: {
  interactionId: string;
  rootDirectory: string;
}): WorkerTuiPageBridge {
  if (!input.interactionId.trim()) throw bridgeError("tui_page_invalid", "Interaction id is required");
  if (!input.rootDirectory.trim()) throw bridgeError("tui_page_invalid", "Interaction root is required");
  const root = resolve(input.rootDirectory);
  const allowlist = new Set<string>();
  let entryPath: string | null = null;
  let latestCallback: WorkerPageCallback | null = null;
  let callbackWaiter: ((callback: WorkerPageCallback) => void) | null = null;
  const acknowledged = new Set<string>();
  let closed = false;

  const server: Server = createServer((_request, response) => {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    response.end("not found");
  });

  const listening = new Promise<void>((resolveListening, rejectListening) => {
    server.once("error", rejectListening);
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      server.off("error", rejectListening);
      resolveListening();
    });
  });

  async function load(path: string): Promise<{ body: Buffer; contentType: string }> {
    const normalized = normalizePath(path);
    if (!allowlist.has(normalized)) throw bridgeError("tui_page_not_found", "TUI page resource is not registered");
    const candidate = resolve(root, normalized);
    await assertContained(root, candidate).catch((error) => {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        throw bridgeError("tui_page_not_found", "TUI page resource was not found");
      }
      throw error;
    });
    const contentType = mimeType(normalized);
    if (!contentType) throw bridgeError("tui_page_mime_invalid", "TUI page MIME type is not allowed");
    const body = await readFile(candidate);
    if (body.byteLength > MAX_PAGE_BYTES) throw bridgeError("tui_page_too_large", "TUI page resource is too large");
    return { body, contentType };
  }

  return {
    async register(registration) {
      if (closed) throw bridgeError("tui_page_closed", "TUI page bridge is closed");
      const entry = normalizePath(registration.entryPath);
      const contentType = mimeType(entry);
      if (!contentType || !contentType.startsWith("text/html")) {
        throw bridgeError("tui_page_path_invalid", "TUI page entry must be HTML");
      }
      const assets = registration.assets.map(normalizePath);
      if (new Set(assets).size !== assets.length || assets.includes(entry)) {
        throw bridgeError("tui_page_path_invalid", "TUI page assets must be unique");
      }
      const candidates = [entry, ...assets];
      for (const candidate of candidates) {
        if (!mimeType(candidate)) throw bridgeError("tui_page_path_invalid", "TUI page resource type is not allowed");
        await assertContained(root, resolve(root, candidate)).catch((error) => {
          if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
            throw bridgeError("tui_page_path_invalid", "TUI page resource was not found");
          }
          throw error;
        });
      }
      allowlist.clear();
      for (const candidate of candidates) allowlist.add(candidate);
      entryPath = entry;
      return { entryPath: entry };
    },
    async handleProxyRequest(request) {
      if (closed) throw bridgeError("tui_page_closed", "TUI page bridge is closed");
      if (!entryPath) throw bridgeError("tui_page_not_ready", "TUI page bridge has no registered entry");
      if (request.method === "POST") {
        return {
          status: 405,
          contentType: "text/plain; charset=utf-8",
          bodyBase64: Buffer.from("method not allowed").toString("base64"),
          checksum: createHash("sha256").update("method not allowed").digest("hex"),
          cacheControl: "private, no-store, max-age=0",
          vary: "Cookie",
        };
      }
      if (!isAllowedAccept(request.headers.accept)) {
        return {
          status: 415,
          contentType: "text/plain; charset=utf-8",
          bodyBase64: Buffer.from("unsupported media type").toString("base64"),
          checksum: createHash("sha256").update("unsupported media type").digest("hex"),
          cacheControl: "private, no-store, max-age=0",
          vary: "Cookie",
        };
      }
      try {
        const loaded = await load(request.path);
        return {
          status: 200,
          contentType: loaded.contentType,
          bodyBase64: loaded.body.toString("base64"),
          checksum: createHash("sha256").update(loaded.body).digest("hex"),
          cacheControl: "private, no-store, max-age=0",
          vary: "Cookie",
        };
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? String(error.code) : "tui_page_invalid";
        const status = code === "tui_page_too_large" ? 413 : code === "tui_page_mime_invalid" ? 415 : 404;
        const body = Buffer.from(code);
        return {
          status,
          contentType: "text/plain; charset=utf-8",
          bodyBase64: body.toString("base64"),
          checksum: createHash("sha256").update(body).digest("hex"),
          cacheControl: "private, no-store, max-age=0",
          vary: "Cookie",
        };
      }
    },
    waitForCallback() {
      if (latestCallback) return Promise.resolve(latestCallback);
      return new Promise<WorkerPageCallback>((resolveCallback) => {
        callbackWaiter = resolveCallback;
      });
    },
    acknowledgeCallback(submissionId) {
      if (latestCallback?.submissionId !== submissionId) return;
      acknowledged.add(submissionId);
      latestCallback = null;
    },
    deliverCallback(callback) {
      if (acknowledged.has(callback.submissionId) || latestCallback?.submissionId === callback.submissionId) {
        return { accepted: true, duplicate: true };
      }
      if (latestCallback) return { accepted: false, duplicate: false };
      latestCallback = callback;
      callbackWaiter?.(callback);
      callbackWaiter = null;
      return { accepted: true, duplicate: false };
    },
    address() {
      const address = server.address() as AddressInfo | null;
      return address
        ? { address: address.address, family: address.family, port: address.port }
        : null;
    },
    async close() {
      closed = true;
      callbackWaiter = null;
      await listening.catch(() => undefined);
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
