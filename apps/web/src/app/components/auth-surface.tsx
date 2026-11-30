import { ArrowRight, CircleHelp } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import "./public-home.css";
import "./auth-surface.css";

const UPSTREAM_REPOSITORY_URL = "https://github.com/humanThreads/humanthread";

function GitHubMark() {
  return (
    <svg className="github-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M12 .7C5.7.7.6 5.8.6 12.1c0 5 3.2 9.2 7.7 192.0.2.10.8-.3.8-.6v-2c-3.3.7-4-1.6-4-1.6-.5-1.4-1.3-1.8-1.3-1.8-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1.1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-5.9 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2.9-.3 2-.4 3-.4s2.1.1 3 .4c2.3-1.5 3.3-1.2 3.3-1.2.7 1.7.3 2.9.1 3.2.8.8 1.2 1.9 1.2 3.2 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.2c0 .3.2.7.8.6 4.5-1.5 7.7-5.8 7.7-10.7C23.4 5.8 18.3.7 12 .7Z"
      />
    </svg>
  );
}

export interface AuthFact {
  label: string;
  value: string;
}

export function AuthSurface({
  eyebrow,
  title,
  statement,
  body,
  facts,
  asideLabel,
  asideHref,
  children,
}: {
  eyebrow: string;
  title: string;
  statement: string;
  body: string;
  facts: readonly AuthFact[];
  asideLabel: string;
  asideHref: string;
  children: ReactNode;
}) {
  return (
    <div
      className="ht-public-home auth-shell"
      data-material="clear"
      data-motion="active"
      data-background="soft"
      data-palette="light"
    >
      <div className="process-backdrop" aria-hidden="true">
        <video
          className="process-video"
          autoPlay
          muted
          loop
          playsInline
          preload="metadata"
          poster="/media/thread-process-poster.png"
        >
          <source src="/media/thread-process.mp4" type="video/mp4" />
        </video>
        <div className="process-veil" />
      </div>

      <a className="skip-link" href="#auth-main">跳到主要内容</a>

      <header className="top-shell">
        <div className="top-shell__inner glass-surface">
          <Link className="brand" href="/" aria-label="HumanThread 首页">
            <span className="brand__mark" aria-hidden="true">
              {/* eslint-disable-next-line @next/next/no-img-element -- brand mark is a static svg asset */}
              <img src="/brand/humanthread-mark.svg" alt="" width={30} height={30} />
            </span>
            <span className="brand__name">HumanThread</span>
          </Link>

          <nav className="primary-nav" aria-label="账户页导航">
            <Link href="/">首页</Link>
            <Link href="/help">帮助中心</Link>
            <a
              className="nav-external"
              href={UPSTREAM_REPOSITORY_URL}
              target="_blank"
              rel="noreferrer noopener"
            >
              <GitHubMark />
              GitHub
            </a>
          </nav>

          <div className="account-actions">
            <Link className="nav-utility" href="/help" aria-label="帮助中心">
              <CircleHelp aria-hidden="true" />
            </Link>
            <Link className="primary-action primary-action--compact" data-tone="primary" href={asideHref}>
              {asideLabel}
              <ArrowRight aria-hidden="true" />
            </Link>
          </div>
        </div>
      </header>

      <main id="auth-main" className="auth-main">
        <section className="auth-layout">
          <div className="auth-copy">
            <p className="hero__eyebrow">{eyebrow}</p>
            <h1>{title}</h1>
            <p className="auth-statement">{statement}</p>
            <p className="auth-body">{body}</p>
            <dl className="hero__facts">
              {facts.map((fact) => (
                <div key={fact.label}>
                  <dt>{fact.label}</dt>
                  <dd>{fact.value}</dd>
                </div>
              ))}
            </dl>
          </div>

          <div className="auth-card glass-surface">{children}</div>
        </section>
      </main>

      <footer className="site-footer">
        <div className="site-footer__brand">
          {/* eslint-disable-next-line @next/next/no-img-element -- brand mark is a static svg asset */}
          <img src="/brand/humanthread-mark.svg" alt="" width={24} height={24} />
          <span>HumanThread</span>
        </div>
        <p>会话只在当前账号与可访问 Space 内生效</p>
        <Link href="/help">帮助中心</Link>
        <a
          className="site-footer__github"
          href={UPSTREAM_REPOSITORY_URL}
          target="_blank"
          rel="noreferrer noopener"
        >
          <GitHubMark />
          GitHub
        </a>
        <span>AGPL-3.0 · 自托管</span>
      </footer>
    </div>
  );
}
