import { describe, expect, it } from "vitest";

import { isPublicGatewayEndpoint, publicGatewayEntry } from "./public-endpoint";

describe("gateway public endpoint projection", () => {
  it("prefers a non-loopback group endpoint and never exposes pod-local addresses", () => {
    expect(publicGatewayEntry({
      endpointHints: ["http://127.0.0.1:43180", "https://gateway.example.cn"],
      nodes: [{ endpoint: "http://192.0.2.10:43180" }],
    })).toBe("https://gateway.example.cn");
    expect(publicGatewayEntry({
      endpointHints: ["http://127.0.0.1:43180"],
      nodes: [{ endpoint: "http://localhost:43180" }],
    })).toBeNull();
  });

  it("rejects credential-bearing and relative endpoint values", () => {
    expect(isPublicGatewayEndpoint("https://user:secret@gateway.example.cn")).toBe(false);
    expect(isPublicGatewayEndpoint("/gateway")).toBe(false);
    expect(isPublicGatewayEndpoint("https://gateway.example.cn/admin")).toBe(false);
    expect(isPublicGatewayEndpoint("https://gateway.example.cn")).toBe(true);
  });
});
