import { LogIn } from "lucide-react";
import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import {
  hasWorkbenchAuthenticationCookie,
  resolveWorkbenchSession,
} from "../../lib/workbench/workbench-session";
import {
  getSingleWorkbenchAuthParam,
  getWorkbenchAuthErrorMessage,
  isWorkbenchSessionAuthenticated,
  normalizeWorkbenchRedirectPath,
  type WorkbenchLoginSearchParams,
} from "../../lib/workbench/workbench-auth-guard";
import { AuthSurface } from "../components/auth-surface";
import { loginWorkbenchAction } from "../workbench/actions";

export const dynamic = "force-dynamic";
export const LOGIN_DEFAULT_REDIRECT_TO = "/dashboard";
export const LOGIN_REGISTER_HREF = `/register?redirectTo=${encodeURIComponent(LOGIN_DEFAULT_REDIRECT_TO)}`;
export const LOGIN_ERROR_LABEL = "登录失败";
export const LOGIN_EMAIL_PLACEHOLDER = "请输入登录邮箱";
export const LOGIN_SURFACE_COPY = {
  title: "登录 HumanThread",
  note: "会话只在当前账号与可访问 Space 内生效。",
} as const;

const LOGIN_FACTS = [
  { label: "空间", value: "公司空间与个人空间互相隔离" },
  { label: "权限", value: "按 Space 与项目角色生效" },
  { label: "执行", value: "Agent 与 Loop 沿用同一权限" },
] as const;

interface LoginPageProps {
  searchParams?: Promise<WorkbenchLoginSearchParams>;
}

export default async function LoginPage({ searchParams }: LoginPageProps) {
  const resolvedSearchParams = await searchParams;
  const normalizedRedirectTo = normalizeWorkbenchRedirectPath(
    getSingleWorkbenchAuthParam(resolvedSearchParams?.redirectTo),
  );
  const redirectTo = normalizedRedirectTo === "/"
    ? LOGIN_DEFAULT_REDIRECT_TO
    : normalizedRedirectTo;
  const registerHref = `/register?redirectTo=${encodeURIComponent(redirectTo)}`;
  const errorMessage = getWorkbenchAuthErrorMessage(resolvedSearchParams?.error);
  const cookieStore = await cookies();
  let session;
  const getCookieValue = (name: string) => cookieStore.get(name)?.value;

  if (hasWorkbenchAuthenticationCookie(getCookieValue)) {
    session = await resolveWorkbenchSession({ getCookieValue });
  }

  if (session && isWorkbenchSessionAuthenticated(session)) redirect(redirectTo);

  return (
    <AuthSurface
      eyebrow="欢迎回来"
      title="登录 HumanThread"
      statement="接着上次的线程，继续推进目标"
      body="需求、文档、任务、Agent 执行与人工确认都在同一条线程上。登录后回到你的工作台，继续处理当前焦点。"
      facts={LOGIN_FACTS}
      asideLabel="创建账号"
      asideHref={registerHref}
    >
      <header className="auth-card__head">
        <span className="auth-card__badge">
          <LogIn aria-hidden="true" size={12} strokeWidth={2} />
          账号登录
        </span>
        <h2>{LOGIN_SURFACE_COPY.title}</h2>
        <p>进入项目、任务、文档与 Agent 协作工作台。</p>
      </header>

      <form action={loginWorkbenchAction} className="auth-form">
        <input type="hidden" name="redirectTo" value={redirectTo} />
        {errorMessage ? (
          <div role="alert" className="auth-error">
            <strong>{LOGIN_ERROR_LABEL}</strong>
            <div>{errorMessage}</div>
          </div>
        ) : null}
        <label className="auth-field">
          <span>登录邮箱</span>
          <input
            className="auth-input"
            type="email"
            name="email"
            required
            autoComplete="email"
            placeholder={LOGIN_EMAIL_PLACEHOLDER}
          />
        </label>
        <label className="auth-field">
          <span>登录密码</span>
          <input
            className="auth-input"
            type="password"
            name="password"
            required
            autoComplete="current-password"
            placeholder="输入密码"
          />
        </label>
        <button type="submit" className="primary-action auth-submit">
          登录并进入工作台
        </button>
        <p className="auth-note">{LOGIN_SURFACE_COPY.note}</p>
        <p className="auth-switch">
          还没有账号？{" "}
          <Link href={registerHref}>创建账号</Link>
        </p>
      </form>
    </AuthSurface>
  );
}
