import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Home from "./page";
import { PUBLIC_DELIVERY_STAGES, PUBLIC_SHOTS } from "./components/public-home";
import { DEFAULT_SOURCE_REPOSITORY_URL, resolveSourceRepositoryUrl } from "./components/public-home";

const redirect = vi.hoisted(() => vi.fn());
const resolveWorkbenchSession = vi.hoisted(() => vi.fn());
const cookieGet = vi.hoisted(() => vi.fn());

vi.mock("next/headers", () => ({
  cookies: vi.fn().mockResolvedValue({ get: cookieGet }),
}));
vi.mock("next/navigation", () => ({ redirect }));
vi.mock("../lib/workbench/workbench-session", () => ({
  hasWorkbenchAuthenticationCookie: (getCookieValue: (name: string) => string | undefined) => Boolean(
    getCookieValue("ht_web_session"),
  ),
  resolveWorkbenchSession,
}));
vi.mock("../lib/workbench/workbench-auth-guard", () => ({
  isWorkbenchSessionAuthenticated: (session: { loginEmail: string | null; webSessionId: string | null }) => Boolean(session.loginEmail && session.webSessionId),
}));

describe("Public entry", () => {
  beforeEach(() => {
    cookieGet.mockReset();
    resolveWorkbenchSession.mockReset();
    redirect.mockReset();
  });

  it("redirects authenticated visitors to the dashboard", async () => {
    cookieGet.mockReturnValue({ value: "signed" });
    resolveWorkbenchSession.mockResolvedValue({ loginEmail: "owner@example.com", webSessionId: "a".repeat(32) });
    await Home();
    expect(redirect).toHaveBeenCalledWith("/dashboard");
  });

  it("renders the complete delivery thread for anonymous visitors without resolving a session", async () => {
    cookieGet.mockReturnValue(undefined);
    resolveWorkbenchSession.mockResolvedValue({ loginEmail: null });
    const markup = renderToStaticMarkup(await Home());
    expect(markup).toContain("HumanThread");
    expect(markup).toContain("让复杂工作沿着一条线程，从目标走到交付");
    for (const stage of PUBLIC_DELIVERY_STAGES) {
      expect(markup).toContain(stage.label);
    }
    expect(markup).toContain('id="workflow"');
    expect(markup).toContain("实际界面，而不是示意图");
    expect(markup).toContain("平台已经具备的能力");
    expect(markup).toContain("这些工作适合放进同一条线程");
    expect(markup).toContain("平台记录状态，人确认下一步");
    expect(markup).toContain('href="/login?redirectTo=%2Fdashboard"');
    expect(resolveWorkbenchSession).not.toHaveBeenCalled();
  });

  it("renders the reviewed glass landing composition", async () => {
    cookieGet.mockReturnValue(undefined);
    resolveWorkbenchSession.mockResolvedValue({ loginEmail: null });
    const markup = renderToStaticMarkup(await Home());

    expect(markup).toContain('class="ht-public-home"');
    expect(markup).toContain('data-material="clear"');
    expect(markup).toContain("process-backdrop");
    expect(markup).toContain("glass-surface");
    expect(markup).toContain("/media/thread-process.mp4");
    expect(markup).toContain("/media/shots/workbench.png");
    for (const shot of PUBLIC_SHOTS) {
      expect(markup).toContain(shot.label);
      expect(markup).toContain(shot.src);
    }
  });
});

describe("AGPL source repository link", () => {
  beforeEach(() => {
    cookieGet.mockReset();
    resolveWorkbenchSession.mockReset();
    redirect.mockReset();
  });

  it("accepts an absolute http(s) repository URL", () => {
    expect(resolveSourceRepositoryUrl("https://example.com/humanthread")).toBe("https://example.com/humanthread");
  });

  it("falls back to the upstream repository when no override is configured", () => {
    expect(resolveSourceRepositoryUrl(undefined)).toBe(DEFAULT_SOURCE_REPOSITORY_URL);
  });

  it.each([
    ["", "empty"],
    ["   ", "whitespace only"],
    ["javascript:alert(1)", "non-http scheme"],
    ["not-a-url", "relative value"],
  ] as const)("omits the link for %s (%s)", (value, _label) => {
    void _label;
    expect(resolveSourceRepositoryUrl(value)).toBeNull();
  });

  it("renders the configured repository in the landing header and footer", async () => {
    cookieGet.mockReturnValue(undefined);
    resolveWorkbenchSession.mockResolvedValue({ loginEmail: null });
    process.env.HUMANTHREAD_SOURCE_REPOSITORY = "https://example.com/humanthread";
    try {
      const markup = renderToStaticMarkup(await Home());
      expect(markup).toContain('href="https://example.com/humanthread"');
      expect(markup).toContain('rel="noreferrer noopener"');
      expect(markup).not.toContain(DEFAULT_SOURCE_REPOSITORY_URL);
    } finally {
      delete process.env.HUMANTHREAD_SOURCE_REPOSITORY;
    }
  });

  it("renders the upstream repository when no override is configured", async () => {
    cookieGet.mockReturnValue(undefined);
    resolveWorkbenchSession.mockResolvedValue({ loginEmail: null });
    const markup = renderToStaticMarkup(await Home());
    expect(markup).toContain(`href="${DEFAULT_SOURCE_REPOSITORY_URL}"`);
  });

  it("keeps a GitHub entry when a deployment blanks the override", async () => {
    cookieGet.mockReturnValue(undefined);
    resolveWorkbenchSession.mockResolvedValue({ loginEmail: null });
    process.env.HUMANTHREAD_SOURCE_REPOSITORY = "";
    try {
      const markup = renderToStaticMarkup(await Home());
      // The reviewed landing always shows the upstream repository link.
      expect(markup).toContain("https://github.com/humanThreads/humanthread");
    } finally {
      delete process.env.HUMANTHREAD_SOURCE_REPOSITORY;
    }
  });
});

describe("开源入口与开始按钮", () => {
  beforeEach(() => {
    cookieGet.mockReset();
    resolveWorkbenchSession.mockReset();
    redirect.mockReset();
  });

  it("在首页头部提供帮助中心与 GitHub 仓库入口", async () => {
    cookieGet.mockReturnValue(undefined);
    resolveWorkbenchSession.mockResolvedValue({ loginEmail: null });
    const markup = renderToStaticMarkup(await Home());
    expect(markup).toContain('href="/help"');
    expect(markup).toContain("帮助中心");
    expect(markup).toContain(`href="${DEFAULT_SOURCE_REPOSITORY_URL}"`);
    expect(markup).toContain("GitHub 仓库");
  });

  it("渲染截图分区、工作方式与开始入口", async () => {
    cookieGet.mockReturnValue(undefined);
    resolveWorkbenchSession.mockResolvedValue({ loginEmail: null });
    const markup = renderToStaticMarkup(await Home());
    expect(markup).toContain('aria-labelledby="product-title"');
    expect(markup).toContain('aria-labelledby="workflow-title"');
    expect(markup).toContain('aria-labelledby="start-title"');
    expect(markup).toContain("进入工作台");
    expect(markup).toContain("帮助中心");
  });
});
