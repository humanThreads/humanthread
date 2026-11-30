import type { IncomingHttpHeaders, IncomingMessage } from "node:http";

const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;

export async function toWebRequest(
  request: IncomingMessage,
  options: { maxBodyBytes?: number } = {},
): Promise<Request> {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const body = request.method === "GET" || request.method === "HEAD"
    ? undefined
    : await readBody(request, maxBodyBytes);
  const host = headerValue(request.headers, "host") || "localhost";
  const url = new URL(request.url ?? "/", `http://${host}`);
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || name === "host" || name === "content-length" || name === "transfer-encoding") continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }
  return new Request(url, {
    method: request.method ?? "GET",
    headers,
    ...(body === undefined ? {} : { body }),
  });
}

async function readBody(request: IncomingMessage, maxBodyBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > maxBodyBytes) {
      throw Object.assign(new Error("Gateway request body is too large"), {
        code: "gateway_request_too_large",
      });
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}
