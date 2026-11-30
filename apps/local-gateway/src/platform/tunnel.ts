import type { KeyObject } from "node:crypto";

import type { GatewayDatabase } from "../persistence/sqlite";
import { sendGatewaySignedRequest } from "./signed-request";

interface TunnelRequestPayload {
  id: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  bodyBase64: string | null;
}

export function startGatewayTunnel(input: {
  database: GatewayDatabase;
  apiBaseUrl: string;
  gatewayId: string;
  privateKey: KeyObject;
  localBaseUrl: string;
  fetch?: typeof fetch;
}): () => void {
  let stopped = false;
  const pollUrl = new URL("/api/gateway/tunnel/poll", input.apiBaseUrl).toString();
  const resultUrl = new URL("/api/gateway/tunnel/result", input.apiBaseUrl).toString();
  const signed = (url: string, method: "GET" | "POST", body: string) => sendGatewaySignedRequest({
    database: input.database,
    url,
    method,
    body,
    gatewayId: input.gatewayId,
    privateKey: input.privateKey,
    ...(input.fetch ? { fetch: input.fetch } : {}),
  });

  const loop = async () => {
    let delay = 500;
    while (!stopped) {
      try {
        const response = await signed(pollUrl, "GET", "");
        if (!response.ok) throw new Error(`tunnel_poll_${response.status}`);
        const payload = await response.json() as { request?: TunnelRequestPayload | null };
        const request = payload.request;
        if (!request) {
          await new Promise((resolve) => setTimeout(resolve, delay));
          delay = Math.min(2_000, delay + 250);
          continue;
        }
        delay = 250;
        const headers = new Headers(request.headers);
        const body = request.bodyBase64 ? Buffer.from(request.bodyBase64, "base64") : undefined;
        let status = 502;
        let responseHeaders: Record<string, string> = {};
        let responseBody = "";
        try {
          const upstream = await fetch(new URL(request.path, input.localBaseUrl), {
            method: request.method,
            headers,
            ...(body ? { body } : {}),
            redirect: "manual",
          });
          status = upstream.status;
          responseBody = Buffer.from(await upstream.arrayBuffer()).toString("base64");
          responseHeaders = Object.fromEntries([...upstream.headers.entries()].filter(([name]) => (
            ["content-type", "cache-control", "content-disposition", "etag", "last-modified"].includes(name.toLowerCase())
          )));
        } catch {
          responseBody = "";
        }
        const result = JSON.stringify({ id: request.id, status, headers: responseHeaders, bodyBase64: responseBody });
        await signed(resultUrl, "POST", result);
      } catch {
        await new Promise((resolve) => setTimeout(resolve, Math.min(5_000, delay)));
        delay = Math.min(5_000, delay * 2);
      }
    }
  };
  void loop();
  return () => { stopped = true; };
}
