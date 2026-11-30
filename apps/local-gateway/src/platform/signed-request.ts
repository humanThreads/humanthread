import { sign, type KeyObject } from "node:crypto";

import type { GatewayDatabase } from "../persistence/sqlite";
import {
  gatewayRequestBodyDigest,
  gatewayRequestSigningMessage,
} from "./registration";
import { reserveGatewaySequence } from "./sequence";

const deliveryQueues = new WeakMap<GatewayDatabase, Promise<void>>();

export async function sendGatewaySignedRequest(input: {
  database: GatewayDatabase;
  url: string | URL;
  method: "GET" | "POST";
  body: string | ((timestamp: string, sequence: number) => string);
  gatewayId: string;
  privateKey: KeyObject;
  fetch?: typeof fetch;
  now?: () => Date;
  nonce?: () => string;
  headers?: Record<string, string>;
}): Promise<Response> {
  const previous = deliveryQueues.get(input.database) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  deliveryQueues.set(input.database, previous.then(() => current));
  await previous;
  try {
    const sequence = await reserveGatewaySequence(input.database);
    const target = input.url instanceof URL ? input.url : new URL(input.url);
    const timestamp = (input.now ?? (() => new Date()))().toISOString();
    const nonce = (input.nonce ?? (() => crypto.randomUUID()))();
    const body = typeof input.body === "function" ? input.body(timestamp, sequence) : input.body;
    const message = gatewayRequestSigningMessage({
      method: input.method,
      path: `${target.pathname}${target.search}`,
      bodyDigest: gatewayRequestBodyDigest(body),
      timestamp,
      nonce,
      sequence,
    });
    return await (input.fetch ?? fetch)(input.url, {
      method: input.method,
      headers: {
        ...input.headers,
        ...(input.method === "POST" ? { "content-type": "application/json" } : {}),
        accept: "application/json",
        "x-gateway-id": input.gatewayId,
        "x-gateway-timestamp": timestamp,
        "x-gateway-nonce": nonce,
        "x-gateway-sequence": String(sequence),
        "x-gateway-signature": sign(
          null,
          Buffer.from(message, "utf8"),
          input.privateKey,
        ).toString("base64url"),
      },
      ...(input.method === "POST" ? { body } : {}),
    });
  } finally {
    release();
  }
}
