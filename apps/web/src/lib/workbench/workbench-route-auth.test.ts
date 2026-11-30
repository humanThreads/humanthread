import { beforeEach, describe, expect, it, vi } from "vitest";
import { requireWorkbenchIdentity, requireWorkbenchSession } from "./workbench-route-auth";

const cookieGet = vi.hoisted(() => vi.fn());
const redirect = vi.hoisted(() => vi.fn((href: string) => {
  throw new Error(`redirect:${href}`);
}));
const resolveWorkbenchSession = vi.hoisted(() => vi.fn());
const resolveWorkbenchIdentitySession = vi.hoisted(() => vi.fn());

vi.mock("next/headers", () => ({ cookies: vi.fn().mockResolvedValue({ get: cookieGet }) }));
vi.mock("next/navigation", () => ({ redirect }));
vi.mock("./workbench-session", () => ({
  hasWorkbenchAuthenticationCookie: (getCookieValue: (name: string) => string | undefined) => Boolean(
    getCookieValue("ht_web_session"),
  ),
  resolveWorkbenchSession,
  resolveWorkbenchIdentitySession,
}));
vi.mock("./workbench-settings", () => ({ getWorkbenchAccountSettings: vi.fn() }));

describe("requireWorkbenchIdentity", () => {
  it("返回轻量session且不调用legacy context或额外account查询", async () => {
    const { getWorkbenchAccountSettings } = await import("./workbench-settings");
    resolveWorkbenchSession.mockClear(); vi.mocked(getWorkbenchAccountSettings).mockClear();
    const session = { loginEmail: "u@example.com", webSessionId: "s", context: { userId: "u", teamId: "team" }, account: { name: "U" } };
    cookieGet.mockImplementation((name: string) => name === "ht_web_session" ? { value: "token" } : undefined);
    resolveWorkbenchIdentitySession.mockResolvedValue(session);
    expect((await requireWorkbenchIdentity("/projects")).session).toBe(session);
    expect(resolveWorkbenchSession).not.toHaveBeenCalled();
    expect(getWorkbenchAccountSettings).not.toHaveBeenCalled();
  });
  it("每次调用身份resolver，撤销下一请求重定向，异常不伪装未登录", async () => {
    cookieGet.mockReturnValue({ value: "token" });
    resolveWorkbenchIdentitySession.mockReset().mockResolvedValueOnce({ context: { userId: "u", teamId: "t" } }).mockResolvedValueOnce(null);
    await requireWorkbenchIdentity("/tasks");
    await expect(requireWorkbenchIdentity("/tasks")).rejects.toThrow("redirect:/login?redirectTo=%2Ftasks");
    expect(resolveWorkbenchIdentitySession).toHaveBeenCalledTimes(2);
    const error = new Error("database unavailable"); resolveWorkbenchIdentitySession.mockRejectedValueOnce(error);
    await expect(requireWorkbenchIdentity("/tasks")).rejects.toBe(error);
  });
  it("无认证cookie直接redirect不查询", async () => {
    cookieGet.mockReturnValue(undefined); resolveWorkbenchIdentitySession.mockClear();
    await expect(requireWorkbenchIdentity("/projects")).rejects.toThrow("redirect:/login?redirectTo=%2Fprojects");
    expect(resolveWorkbenchIdentitySession).not.toHaveBeenCalled();
  });
});

describe("requireWorkbenchSession", () => {
  beforeEach(() => {
    cookieGet.mockReset();
    redirect.mockClear();
    resolveWorkbenchSession.mockReset();
  });

  it("redirects anonymous routes before resolving database-backed context", async () => {
    cookieGet.mockReturnValue(undefined);

    await expect(requireWorkbenchSession("/reports")).rejects.toThrow(
      "redirect:/login?redirectTo=%2Freports",
    );
    expect(resolveWorkbenchSession).not.toHaveBeenCalled();
  });

  it.each(["ht_workbench_session", "ht_workbench_login_email", "ht_workbench_user_id"])(
    "redirects requests that only carry legacy cookie %s",
    async (legacyCookie) => {
      cookieGet.mockImplementation((name: string) => name === legacyCookie ? { value: "legacy" } : undefined);
      await expect(requireWorkbenchSession("/reports")).rejects.toThrow(
        "redirect:/login?redirectTo=%2Freports",
      );
      expect(resolveWorkbenchSession).not.toHaveBeenCalled();
    },
  );
});
