import { beforeEach, describe, expect, it, vi } from "vitest";

import { POST } from "./route";

vi.mock("@humanthread/db", () => ({
  registerGateway: vi.fn(),
}));

const BODY = {
  installationId: "gateway-installation-a",
  companyId: "company_a",
  haGroupId: "a".repeat(32),
  publicKey: "fixture-public-key-is-not-a-secret",
  fingerprint: `sha256:${"1".repeat(64)}`,
  endpoint: "https://gateway-a.internal",
  role: "leader",
  epoch: 1,
  endpointHints: ["https://gateway-a.internal"],
};

function request(headers: Record<string, string> = {}) {
  return new Request("https://platform.example/api/gateway/register", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(BODY),
  });
}

describe("POST /api/gateway/register", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it("exchanges a one-time binding token without returning it", async () => {
    const { registerGateway } = await import("@humanthread/db");
    vi.mocked(registerGateway).mockResolvedValue({
      nodeId: "b".repeat(32),
      haGroupId: "a".repeat(32),
      registeredAt: "2026-10-28T12:00:00.000Z",
    });

    const response = await POST(request({ "x-gateway-binding-token": "fixture-binding-reference" }));

    expect(response.status).toBe(200);
    expect(registerGateway).toHaveBeenCalledWith(expect.objectContaining({
      bindingToken: "fixture-binding-reference",
      installationId: BODY.installationId,
    }));
    const text = await response.text();
    expect(text).not.toContain("fixture-binding-reference");
    expect(JSON.parse(text)).toMatchObject({ ok: true, result: { nodeId: "b".repeat(32) } });
  });

  it("rejects a consumed token with a stable conflict response", async () => {
    const { registerGateway } = await import("@humanthread/db");
    vi.mocked(registerGateway).mockResolvedValue({ code: "binding_token_consumed" });

    const response = await POST(request({ "x-gateway-binding-token": "fixture-binding-reference" }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ ok: false, errorCode: "binding_token_consumed" });
  });

  it("does not expose an unexpected persistence failure as a validation error", async () => {
    const { registerGateway } = await import("@humanthread/db");
    vi.mocked(registerGateway).mockRejectedValue(new Error("database write failed"));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await POST(request({ "x-gateway-binding-token": "fixture-binding-reference" }));

    expect(await response.json()).toEqual({
      ok: false,
      errorCode: "internal_error",
      message: "Gateway registration failed",
    });
    expect(consoleError).toHaveBeenCalledOnce();
    consoleError.mockRestore();
  });

  it("rejects requests without a binding token before database lookup", async () => {
    const { registerGateway } = await import("@humanthread/db");
    const response = await POST(request());

    expect(response.status).toBe(401);
    expect(registerGateway).not.toHaveBeenCalled();
  });
});
