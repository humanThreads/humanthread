import { describe, expect, it, vi } from "vitest";
import { resolveWorkbenchIdentitySession } from "./workbench-identity";
import { WEB_SESSION_COOKIE } from "./web-session-cookie";

describe("轻量工作台身份session", () => {
  const account = { id: "u", name: "User", email: "u@example.com", status: "active", lastSeenAt: null, avatarUrl: null, avatarUpdatedAt: null, isSiteAdmin: false };
  it("只映射actor/account/team，没有默认project和matter，返回可用于API的身份", async () => {
    const resolveActiveWebSessionIdentity = vi.fn().mockResolvedValue({ userId: "u", teamId: "team", webSessionId: "s", email: "u@example.com", account });
    await expect(resolveWorkbenchIdentitySession({ getCookieValue: (name) => name === WEB_SESSION_COOKIE ? " token " : undefined, resolveActiveWebSessionIdentity })).resolves.toEqual({ loginEmail: "u@example.com", selectedUserId: null, webSessionId: "s", context: { userId: "u", teamId: "team" }, account });
    expect(resolveActiveWebSessionIdentity).toHaveBeenCalledWith({ token: "token" });
  });
  it("缺失cookie或无效会话返回null，无legacy默认用户回退", async () => {
    const resolveActiveWebSessionIdentity = vi.fn().mockResolvedValue(null);
    await expect(resolveWorkbenchIdentitySession({ getCookieValue: () => undefined, resolveActiveWebSessionIdentity })).resolves.toBeNull();
    await expect(resolveWorkbenchIdentitySession({ getCookieValue: () => "  ", resolveActiveWebSessionIdentity })).resolves.toBeNull();
    expect(resolveActiveWebSessionIdentity).not.toHaveBeenCalled();
    await expect(resolveWorkbenchIdentitySession({ getCookieValue: () => "token", resolveActiveWebSessionIdentity })).resolves.toBeNull();
  });
  it("每调用重新解析不缓存，数据库错误传播", async () => {
    const error = new Error("db unavailable");
    const resolver = vi.fn().mockResolvedValueOnce({ userId: "u", teamId: "team", webSessionId: "s", email: "u@example.com", account }).mockResolvedValueOnce(null).mockRejectedValueOnce(error);
    const input = { getCookieValue: () => "token", resolveActiveWebSessionIdentity: resolver };
    expect(await resolveWorkbenchIdentitySession(input)).not.toBeNull();
    expect(await resolveWorkbenchIdentitySession(input)).toBeNull();
    await expect(resolveWorkbenchIdentitySession(input)).rejects.toBe(error);
    expect(resolver).toHaveBeenCalledTimes(3);
  });
});
