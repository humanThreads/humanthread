import { UserRoundPlus } from "lucide-react";
import Link from "next/link";
import {
  getSingleWorkbenchAuthParam,
  getWorkbenchAuthErrorMessage,
  normalizeWorkbenchRedirectPath,
  type WorkbenchLoginSearchParams,
} from "../../lib/workbench/workbench-auth-guard";
import { AuthSurface } from "../components/auth-surface";
import { registerWorkbenchAction } from "../workbench/actions";
import { RegistrationVerificationButton } from "./registration-verification-button";

export const dynamic = "force-dynamic";

interface RegisterPageProps {
  searchParams?: Promise<WorkbenchLoginSearchParams>;
}

export const REGISTER_DEFAULT_REDIRECT_TO = "/dashboard";

export const REGISTER_PROOF_POINTS = [
  "两种入口都创建同一种个人账号",
  "公司是组织，不是登录账号",
  "以后仍可创建或加入更多公司",
] as const;

export const REGISTER_ERROR_LABEL = "注册失败";

const REGISTER_FACTS = [
  { label: "身份", value: "个人账号，可加入多个公司" },
  { label: "空间", value: "个人空间随注册自动创建" },
  { label: "许可", value: "AGPL-3.0 · 可自托管" },
] as const;

export default async function RegisterPage({ searchParams }: RegisterPageProps) {
  const resolvedSearchParams = await searchParams;
  const normalizedRedirectTo = normalizeWorkbenchRedirectPath(
    getSingleWorkbenchAuthParam(resolvedSearchParams?.redirectTo),
  );
  const redirectTo =
    normalizedRedirectTo === "/"
      ? REGISTER_DEFAULT_REDIRECT_TO
      : normalizedRedirectTo;
  const errorMessage = getWorkbenchAuthErrorMessage(
    resolvedSearchParams?.error,
  );

  return (
    <AuthSurface
      eyebrow="创建账号"
      title="先创建个人身份，再选择工作方式"
      statement="从一项最容易卡住的工作开始"
      body="每个人都拥有独立账号与个人空间。你可以直接个人使用，也可以在注册时创建公司并成为首位 owner。"
      facts={REGISTER_FACTS}
      asideLabel="返回登录"
      asideHref={`/login?redirectTo=${encodeURIComponent(redirectTo)}`}
    >
      <header className="auth-card__head">
        <span className="auth-card__badge">
          <UserRoundPlus aria-hidden="true" size={12} strokeWidth={2} />
          注册新账号
        </span>
        <h2>开始使用工作台</h2>
        <p>使用邮箱和密码创建账号。注册成功后会自动登录。</p>
      </header>

      <form action={registerWorkbenchAction} className="auth-form">
        <input type="hidden" name="redirectTo" value={redirectTo} />
        {errorMessage ? (
          <div role="alert" className="auth-error">
            <strong>{REGISTER_ERROR_LABEL}</strong>
            <div>{errorMessage}</div>
          </div>
        ) : null}

        <fieldset className="auth-choice">
          <legend>使用方式</legend>
          <label>
            <span className="auth-choice__title">
              <input type="radio" name="accountType" value="personal" defaultChecked />
              个人使用
            </span>
            <span className="auth-choice__detail">创建个人空间，稍后再加入公司。</span>
          </label>
          <label>
            <span className="auth-choice__title">
              <input type="radio" name="accountType" value="company" />
              创建公司
            </span>
            <span className="auth-choice__detail">同时创建公司空间并成为 owner。</span>
          </label>
        </fieldset>

        <label className="auth-field">
          <span>
            公司名称
            <small>个人使用可留空</small>
          </span>
          <input
            className="auth-input"
            type="text"
            name="companyName"
            autoComplete="organization"
            placeholder="仅选择创建公司时填写"
          />
        </label>

        <label className="auth-field">
          <span>昵称</span>
          <input
            className="auth-input"
            type="text"
            name="name"
            required
            autoComplete="name"
            placeholder="Alice"
          />
        </label>

        <label className="auth-field">
          <span>登录邮箱</span>
          <input
            className="auth-input"
            type="email"
            name="email"
            required
            autoComplete="email"
            placeholder="alice@example.com"
          />
        </label>

        <label className="auth-field">
          <span>邮箱验证码</span>
          <span className="auth-code">
            <input
              className="auth-input"
              type="text"
              name="verificationCode"
              required
              inputMode="numeric"
              pattern="[0-9]{6}"
              placeholder="6 位验证码"
              aria-label="邮箱验证码"
            />
            <RegistrationVerificationButton />
          </span>
        </label>

        <label className="auth-field">
          <span>
            登录密码
            <small>至少 8 位</small>
          </span>
          <input
            className="auth-input"
            type="password"
            name="password"
            required
            minLength={8}
            autoComplete="new-password"
            placeholder="输入登录密码"
          />
        </label>

        <button type="submit" className="primary-action auth-submit">
          注册并进入工作台
        </button>

        <ul className="auth-proof">
          {REGISTER_PROOF_POINTS.map((point) => <li key={point}>{point}</li>)}
        </ul>

        <p className="auth-switch">
          已有账号？{" "}
          <Link href={`/login?redirectTo=${encodeURIComponent(redirectTo)}`}>返回登录</Link>
        </p>
      </form>
    </AuthSurface>
  );
}
