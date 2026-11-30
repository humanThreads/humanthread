import type { ServerResponse } from "node:http";

const allowedResponseHeaders = new Set([
  "cache-control",
  "content-type",
  "expose-set-cookie",
  "request-id",
  "x-request-id",
]);

export async function writeWebResponse(response: ServerResponse, webResponse: Response): Promise<void> {
  const body = Buffer.from(await webResponse.arrayBuffer());
  const headers: Record<string, string | number | string[]> = {};
  for (const [name, value] of webResponse.headers) {
    if (!allowedResponseHeaders.has(name.toLowerCase())) continue;
    headers[name] = value;
  }
  const setCookies = webResponse.headers.getSetCookie();
  if (headers["expose-set-cookie"] === "management-session" && setCookies.length > 0) {
    headers["set-cookie"] = setCookies;
  }
  delete headers["expose-set-cookie"];
  headers["content-length"] = body.byteLength;
  headers["cache-control"] = "no-store";
  response.writeHead(webResponse.status, headers);
  response.end(body);
}
