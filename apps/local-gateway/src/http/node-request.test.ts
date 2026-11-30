import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";

import { describe, expect, it } from "vitest";

import { toWebRequest } from "./node-request";

function message(input: {
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  body?: string;
}): IncomingMessage {
  const stream = Readable.from(input.body ? [Buffer.from(input.body)] : []);
  return Object.assign(stream, {
    method: input.method ?? "GET",
    url: input.url ?? "/",
    headers: input.headers ?? {},
  }) as IncomingMessage;
}

describe("Node request bridge", () => {
  it("preserves method, path, authorization, request id and body", async () => {
    const request = await toWebRequest(message({
      method: "POST",
      url: "/v1/responses?trace=1",
      headers: {
        host: "gateway.internal",
        authorization: "Bearer fixture",
        "x-request-id": "request-1",
        "content-type": "application/json",
      },
      body: '{"input":"hello"}',
    }));

    expect(request.method).toBe("POST");
    expect(request.url).toBe("http://gateway.internal/v1/responses?trace=1");
    expect(request.headers.get("authorization")).toBe("Bearer fixture");
    expect(request.headers.get("x-request-id")).toBe("request-1");
    await expect(request.text()).resolves.toBe('{"input":"hello"}');
  });

  it("rejects an oversized body with a stable gateway limit error", async () => {
    await expect(toWebRequest(message({
      method: "POST",
      headers: { host: "gateway.internal" },
      body: "x".repeat(32),
    }), { maxBodyBytes: 16 })).rejects.toMatchObject({ code: "gateway_request_too_large" });
  });
});
