// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PluginTrustRoots } from "./plugin-trust-roots";

beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const roots = [{
  id: "a".repeat(32),
  publisherId: "acme",
  fingerprint: "b".repeat(64),
  notBefore: "2026-01-01T00:00:00.000Z",
  expiresAt: "2027-01-01T00:00:00.000Z",
  revokedAt: null,
  status: "active",
}];

describe("信任根管理", () => {
  it("列出现有信任根，展示发布者与指纹", () => {
    render(<PluginTrustRoots companyId="company_1" canManage roots={roots} />);
    expect(screen.getByText("acme")).not.toBeNull();
    // 指纹要截断展示，避免撑破布局
    expect(screen.getByText(/bbbbbbbb/u)).not.toBeNull();
  });

  it("没有信任根时给出可操作提示，而不是空白", () => {
    render(<PluginTrustRoots companyId="company_1" canManage roots={[]} />);
    expect(screen.getByText(/还没有信任根|尚未登记/u)).not.toBeNull();
  });

  it("只读用户看不到登记入口", () => {
    render(<PluginTrustRoots companyId="company_1" canManage={false} roots={roots} />);
    expect(screen.queryByRole("button", { name: /登记信任根/u })).toBeNull();
  });

  it("管理员可提交公钥登记信任根", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true, result: roots[0] }), { status: 201 }));
    render(<PluginTrustRoots companyId="company_1" canManage roots={[]} />);
    fireEvent.click(screen.getByRole("button", { name: /登记信任根/u }));
    fireEvent.change(screen.getByLabelText("发布者 ID"), { target: { value: "acme" } });
    fireEvent.change(screen.getByLabelText("公钥 JWK"), { target: { value: JSON.stringify({ kty: "OKP", crv: "Ed25519", x: "test-x" }) } });
    fireEvent.click(screen.getByRole("button", { name: "提交登记" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/plugins/trust-roots", expect.objectContaining({ method: "POST" })));
  });

  it("公钥不是合法 JWK 时报错，不发请求", async () => {
    const fetchMock = vi.mocked(fetch);
    render(<PluginTrustRoots companyId="company_1" canManage roots={[]} />);
    fireEvent.click(screen.getByRole("button", { name: /登记信任根/u }));
    fireEvent.change(screen.getByLabelText("发布者 ID"), { target: { value: "acme" } });
    fireEvent.change(screen.getByLabelText("公钥 JWK"), { target: { value: "{not-json" } });
    fireEvent.click(screen.getByRole("button", { name: "提交登记" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/JWK/u));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
