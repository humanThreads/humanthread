import { describe, expect, it } from "vitest";

import { writeWebResponse } from "./node-response";

describe("Node response bridge", () => {
  it("preserves status, safe headers and JSON body while dropping sensitive upstream headers", async () => {
    let status = 0;
    let headers: Record<string, string | number | readonly string[]> = {};
    let body = Buffer.alloc(0);
    const response = {
      writeHead(nextStatus: number, nextHeaders: Record<string, string | number | readonly string[]>) {
        status = nextStatus;
        headers = nextHeaders;
        return this;
      },
      end(payload: Buffer) {
        body = payload;
      },
    };

    await writeWebResponse(response as never, Response.json({ ok: true }, {
      status: 201,
      headers: {
        "content-type": "application/json",
        "set-cookie": "upstream=secret",
        "x-upstream-token": "secret",
      },
    }));

    expect(status).toBe(201);
    expect(headers["content-type"]).toBe("application/json");
    expect(headers).not.toHaveProperty("set-cookie");
    expect(headers).not.toHaveProperty("x-upstream-token");
    expect(JSON.parse(body.toString("utf8"))).toEqual({ ok: true });
  });

  it("forwards a local management session cookie only through the explicit bridge marker", async () => {
    let headers: Record<string, string | number | readonly string[]> = {};
    const response = {
      writeHead(_status: number, nextHeaders: Record<string, string | number | readonly string[]>) {
        headers = nextHeaders;
        return this;
      },
      end() {},
    };

    await writeWebResponse(response as never, Response.json({ ok: true }, {
      headers: {
        "set-cookie": "humanthread_gateway_admin_session=fixture; HttpOnly; Secure; SameSite=Strict",
        "expose-set-cookie": "management-session",
      },
    }));

    expect(headers["set-cookie"]).toEqual([
      "humanthread_gateway_admin_session=fixture; HttpOnly; Secure; SameSite=Strict",
    ]);
    expect(headers).not.toHaveProperty("expose-set-cookie");
  });
});
