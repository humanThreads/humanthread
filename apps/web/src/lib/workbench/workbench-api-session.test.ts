import { afterEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../../../../../packages/db/src/index";
import * as webSessionStore from "./web-session-store";
import * as workbenchContext from "./workbench-context";
import {
  resolveDesktopApiActor,
  resolveWorkbenchApiActor,
} from "./workbench-api-session";

const now = new Date("2026-07-27T08:00:00.000Z");

describe("desktop API actor", () => {
  it("revalidates the signed subject against an active database session", async () => {
    await expect(
      resolveDesktopApiActor("v1.access.signature", {
        now: () => now,
        verifyAccessToken: () => ({
          userId: "user_1",
          sessionId: "desktop_session_1",
          issuedAt: new Date("2026-07-27T07:55:00.000Z"),
          expiresAt: new Date("2026-07-27T08:10:00.000Z"),
        }),
        loadSession: async () => ({
          id: "desktop_session_1",
          userId: "user_1",
          status: "active",
          expiresAt: new Date("2026-08-26T08:00:00.000Z"),
          revokedAt: null,
          user: { status: "active" },
        }),
      }),
    ).resolves.toEqual({ userId: "user_1", sessionId: "desktop_session_1" });
  });

  it("rejects a session that belongs to another user", async () => {
    await expect(
      resolveDesktopApiActor("v1.access.signature", {
        now: () => now,
        verifyAccessToken: () => ({
          userId: "user_attacker",
          sessionId: "desktop_session_1",
          issuedAt: new Date("2026-07-27T07:55:00.000Z"),
          expiresAt: new Date("2026-07-27T08:10:00.000Z"),
        }),
        loadSession: async () => ({
          id: "desktop_session_1",
          userId: "user_owner",
          status: "active",
          expiresAt: new Date("2026-08-26T08:00:00.000Z"),
          revokedAt: null,
          user: { status: "active" },
        }),
      }),
    ).rejects.toThrow("Desktop session is unavailable");
  });
});

describe("workbench API actor", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function webSessionRow(overrides: Record<string, unknown> = {}) {
    return {
      id: "a".repeat(32),
      userId: "user_owner",
      status: "active",
      revokedAt: null,
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      lastSeenAt: new Date(),
      user: { email: "owner@example.com", status: "active" },
      ...overrides,
    };
  }

  it("默认 Cookie 认证仅查询有效会话，不加载默认工作台上下文", async () => {
    const findUnique = vi.spyOn(prisma.webSession, "findUnique")
      .mockResolvedValue(webSessionRow() as never);
    const getWorkbenchContext = vi.spyOn(workbenchContext, "getWorkbenchContext")
      .mockRejectedValue(new Error("不得加载工作台上下文"));

    await expect(resolveWorkbenchApiActor(new Request("https://host/api/tasks", {
      headers: { cookie: "ht_web_session=opaque" },
    }))).resolves.toEqual({
      userId: "user_owner",
      webSessionId: "a".repeat(32),
      authKind: "web_session",
    });
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { tokenHash: webSessionStore.hashWebSessionToken("opaque") },
    }));
    expect(getWorkbenchContext).not.toHaveBeenCalled();
  });

  it.each([
    ["不存在", null],
    ["状态失效", { status: "revoked" }],
    ["已撤销", { revokedAt: now }],
    ["已过期", { expiresAt: new Date("2000-01-01T00:00:00.000Z") }],
    ["用户停用", { user: { email: "owner@example.com", status: "disabled" } }],
    ["用户缺少邮箱", { user: { email: null, status: "active" } }],
  ])("默认 Cookie 认证拒绝%s会话且不加载上下文", async (_label, overrides) => {
    vi.spyOn(prisma.webSession, "findUnique")
      .mockResolvedValue(overrides === null ? null : webSessionRow(overrides) as never);
    const updateMany = vi.spyOn(prisma.webSession, "updateMany");
    const getWorkbenchContext = vi.spyOn(workbenchContext, "getWorkbenchContext")
      .mockRejectedValue(new Error("不得加载工作台上下文"));

    await expect(resolveWorkbenchApiActor(new Request("https://host/api/tasks", {
      headers: { cookie: "ht_web_session=opaque" },
    }))).rejects.toThrow("Workbench API authentication required");
    expect(getWorkbenchContext).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("可注入轻量会话解析器，且优先于旧工作台解析器", async () => {
    const resolveActiveWebSession = vi.fn().mockResolvedValue({
      userId: "user_owner",
      webSessionId: "a".repeat(32),
      email: "owner@example.com",
    });
    const resolveWorkbenchSession = vi.fn();

    await expect(resolveWorkbenchApiActor(new Request("https://host/api/tasks", {
      headers: { cookie: "ht_web_session=%20opaque%20" },
    }), { resolveActiveWebSession, resolveWorkbenchSession })).resolves.toEqual({
      userId: "user_owner",
      webSessionId: "a".repeat(32),
      authKind: "web_session",
    });
    expect(resolveActiveWebSession).toHaveBeenCalledWith({ token: "opaque" });
    expect(resolveWorkbenchSession).not.toHaveBeenCalled();
  });

  it("resolves the Web actor only from the database session cookie", async () => {
    const resolveWorkbenchSession = vi.fn().mockResolvedValue({
      loginEmail: "owner@example.com",
      webSessionId: "a".repeat(32),
      context: { userId: "user_owner" },
    });

    await expect(
      resolveWorkbenchApiActor(
        new Request("http://localhost/api/documents/doc_1?userId=user_attacker", {
          headers: { cookie: "ht_web_session=opaque" },
        }),
        { resolveWorkbenchSession },
      ),
    ).resolves.toEqual({
      userId: "user_owner",
      webSessionId: "a".repeat(32),
      authKind: "web_session",
    });
  });

  it.each([
    "ht_workbench_session=legacy-signed",
    "ht_workbench_login_email=owner@example.com",
    "ht_workbench_user_id=user_owner",
  ])("rejects legacy Web authentication: %s", async (cookie) => {
    const resolveWorkbenchSession = vi.fn();
    await expect(resolveWorkbenchApiActor(
      new Request("https://host/api/tasks", { headers: { cookie } }),
      { resolveWorkbenchSession },
    )).rejects.toThrow("Workbench API authentication required");
    expect(resolveWorkbenchSession).not.toHaveBeenCalled();
  });

  it("resolves a human actor from a desktop access token", async () => {
    const resolveDesktopActor = vi.fn().mockResolvedValue({
      userId: "user_1",
      sessionId: "desktop_session_1",
    });

    await expect(
      resolveWorkbenchApiActor(
        new Request("https://host/api/tasks", {
          headers: { authorization: "Bearer v1.desktop_access.signature" },
        }),
        {
          resolveDesktopActor,
          resolveWorkbenchSession: vi.fn(),
        },
      ),
    ).resolves.toEqual({
      userId: "user_1",
      authKind: "desktop_token",
      sessionId: "desktop_session_1",
    });
    expect(resolveDesktopActor).toHaveBeenCalledWith("v1.desktop_access.signature");
  });

  it("rejects an Agent device token at the human actor boundary", async () => {
    const resolveDesktopActor = vi.fn();

    await expect(
      resolveWorkbenchApiActor(
        new Request("https://host/api/tasks", {
          headers: { authorization: "Bearer ht_device_1" },
        }),
        {
          resolveDesktopActor,
          resolveWorkbenchSession: vi.fn(),
        },
      ),
    ).rejects.toThrow("Workbench API authentication required");
    expect(resolveDesktopActor).not.toHaveBeenCalled();
  });

  it("rejects requests without an authenticated session", async () => {
    const resolveWorkbenchSession = vi.fn().mockRejectedValue(new Error("database unavailable"));

    await expect(
      resolveWorkbenchApiActor(new Request("http://localhost/api/documents/doc_1"), {
        resolveWorkbenchSession,
      }),
    ).rejects.toThrow("Workbench API authentication required");
    expect(resolveWorkbenchSession).not.toHaveBeenCalled();
  });
});
