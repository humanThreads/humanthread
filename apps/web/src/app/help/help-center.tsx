"use client";

import {
  BadgeCheck,
  CircleHelp,
  FolderKanban,
  LayoutDashboard,
  MessagesSquare,
  MonitorSmartphone,
  Plug,
  Search,
  Server,
  Terminal,
} from "lucide-react";
import Link from "next/link";
import { Fragment, useMemo, useState, type ReactNode } from "react";
import { HELP_MANUAL_COMPLETE, type HelpManualBlock, type HelpManualDivision } from "./help-manual";
import "./help-center.css";
import "./help-contact.css";

const DIVISION_ICONS: Record<string, typeof LayoutDashboard> = {
  platform: LayoutDashboard,
  mcp: Plug,
  cli: Terminal,
  project: FolderKanban,
  client: MonitorSmartphone,
  worker: Server,
  closure: BadgeCheck,
  contact: MessagesSquare,
};

// The reviewed sample keeps its sidebar curated: `platform-menu` is rendered in
// the document but intentionally left out of the table of contents. Keep the
// same list so the TOC matches the sample one-for-one.
const TOC_SECTION_IDS = new Set([
  "platform-concepts",
  "platform-menus",
  "platform-global",
  "platform-task-status",
  "platform-settings",
  "mcp-config",
  "mcp-tools",
  "mcp-web-only",
  "mcp-permission",
  "cli-reference",
  "cli-flow",
  "cli-local",
  "cli-errors",
  "project-settings",
  "project-link",
  "client-targets",
  "client-binding",
  "worker-env",
  "worker-docker",
  "worker-k8s",
  "worker-health",
]);

function renderInline(text: string): ReactNode {
  return text
    .split(/(\*\*[^*]+\*\*|`[^`]+`)/gu)
    .filter((part) => part.length > 0)
    .map((part, index) => {
      if (part.startsWith("**") && part.endsWith("**")) {
        return <strong key={`strong:${index}`}>{part.slice(2, -2)}</strong>;
      }
      if (part.startsWith("`") && part.endsWith("`")) {
        return <code key={`code:${index}`}>{part.slice(1, -1)}</code>;
      }
      return <Fragment key={`text:${index}`}>{part}</Fragment>;
    });
}

function ManualBlocks({ blocks }: { blocks: readonly HelpManualBlock[] }) {
  return blocks.map((block, index) => {
    if (block.kind === "paragraph") {
      return <p key={`p:${index}`} className="help-para">{renderInline(block.text)}</p>;
    }
    if (block.kind === "lead") {
      return <p key={`lead:${index}`} className="help-section-lead">{renderInline(block.text)}</p>;
    }
    if (block.kind === "note") {
      return <p key={`note:${index}`} className="help-note">{renderInline(block.text)}</p>;
    }
    if (block.kind === "code") {
      return <pre key={`code:${index}`} className="help-code"><code>{block.text}</code></pre>;
    }
    if (block.kind === "contact") {
      return (
        <div key={`contact:${index}`} className="help-contact">
          <figure className="help-contact__channel">
            {/* eslint-disable-next-line @next/next/no-img-element -- static QR asset */}
            <img
              src={block.wechatImageSrc}
              alt={block.wechatImageAlt}
              width={188}
              height={171}
            />
            <figcaption>
              <strong>微信群</strong>
              <small>扫码加入 HumanThread 微信交流群</small>
            </figcaption>
          </figure>
          <div className="help-contact__channel help-contact__channel--email">
            <span className="help-contact__mark" aria-hidden="true">@</span>
            <div>
              <strong>邮箱</strong>
              <a href={`mailto:${block.email}`}>{block.email}</a>
              <small>账号、权限与需要跟踪的问题建议走邮件。</small>
            </div>
          </div>
        </div>
      );
    }
    if (block.kind === "list" || block.kind === "steps") {
      const ListTag = block.kind === "steps" ? "ol" : "ul";
      return (
        <ListTag key={`list:${index}`} className={block.kind === "steps" ? "help-steps" : "help-list"}>
          {block.items.map((item, itemIndex) => (
            <li key={`item:${itemIndex}`}>{renderInline(item)}</li>
          ))}
        </ListTag>
      );
    }
    if (block.kind === "table") {
      if (block.variant === "closure") {
        return (
          <table key={`table:${index}`} className="help-closure">
            <thead>
              <tr>{block.head.map((cell, cellIndex) => <th key={`th:${cellIndex}`}>{renderInline(cell)}</th>)}</tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={`tr:${rowIndex}`}>
                  {row.map((cell, cellIndex) => <td key={`td:${cellIndex}`}>{renderInline(cell)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        );
      }
      return (
        <div key={`table:${index}`} className="help-table">
          <div className="help-table__head">
            {block.head.map((cell, cellIndex) => <span key={`head:${cellIndex}`}>{renderInline(cell)}</span>)}
          </div>
          {block.rows.map((row, rowIndex) => (
            <div key={`row:${rowIndex}`} className="help-table__row">
              {row.map((cell, cellIndex) => <span key={`cell:${cellIndex}`}>{renderInline(cell)}</span>)}
            </div>
          ))}
        </div>
      );
    }
    return (
      <Fragment key={`menu:${index}`}>
        <h4 id={block.id || undefined} className="help-menu-title">{block.title}</h4>
        <ManualBlocks blocks={block.blocks} />
      </Fragment>
    );
  });
}

function DivisionArticle({
  division,
  index,
  hidden,
}: {
  division: HelpManualDivision;
  index: number;
  hidden: boolean;
}) {
  const Icon = DIVISION_ICONS[division.id] ?? CircleHelp;
  return (
    <article className="help-section" id={division.id} data-help-group={division.id} hidden={hidden}>
      <div className="help-section-head">
        <span>{String(index + 1).padStart(2, "0")}</span>
        <span className="help-section-icon"><Icon aria-hidden="true" size={18} strokeWidth={1.7} /></span>
        <div>
          <h2>{division.title}</h2>
          <small>{division.tagline}</small>
        </div>
      </div>
      {division.sections.map((section) => (
        <Fragment key={`${division.id}:${section.id}:${section.title}`}>
          {section.title ? (
            <h3 className="help-subhead" id={section.id || undefined}>{section.title}</h3>
          ) : null}
          <ManualBlocks blocks={section.blocks} />
        </Fragment>
      ))}
    </article>
  );
}

export function HelpCenter({
  sourceRepositoryUrl,
}: {
  sourceRepositoryUrl: string;
}) {
  const [query, setQuery] = useState("");
  const trimmedQuery = query.trim().toLocaleLowerCase();

  const matches = useMemo(
    () =>
      HELP_MANUAL_COMPLETE.map((division) => ({
        division,
        matched: trimmedQuery.length === 0
          || JSON.stringify(division).toLocaleLowerCase().includes(trimmedQuery),
      })),
    [trimmedQuery],
  );
  const visibleCount = matches.filter((entry) => entry.matched).length;

  return (
    <div className="ht-help" data-material="clear" data-page="help">
      <header className="page-header">
        <div className="page-header-inner">
          <Link className="page-brand" href="/" aria-label="HumanThread 首页">
            {/* eslint-disable-next-line @next/next/no-img-element -- brand mark is a static svg asset */}
            <img src="/brand/humanthread-mark.svg" alt="" width={30} height={30} />
            <span>HumanThread</span>
          </Link>
          <nav className="page-nav" aria-label="帮助中心导航">
            <Link href="/">首页</Link>
            <Link className="page-action-link" href="/login?redirectTo=%2Fdashboard">
              <LayoutDashboard aria-hidden="true" size={15} strokeWidth={1.8} />
              Dashboard
            </Link>
            <a
              className="header-icon-link"
              href={sourceRepositoryUrl}
              target="_blank"
              rel="noreferrer noopener"
              aria-label="GitHub 仓库"
            >
              <svg className="github-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path
                  fill="currentColor"
                  d="M12 .7C5.7.7.6 5.8.6 12.1c0 5 3.2 9.2 7.7 192.0.2.10.8-.3.8-.6v-2c-3.3.7-4-1.6-4-1.6-.5-1.4-1.3-1.8-1.3-1.8-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1.1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-5.9 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2.9-.3 2-.4 3-.4s2.1.1 3 .4c2.3-1.5 3.3-1.2 3.3-1.2.7 1.7.3 2.9.1 3.2.8.8 1.2 1.9 1.2 3.2 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.2c0 .3.2.7.8.6 4.5-1.5 7.7-5.8 7.7-10.7C23.4 5.8 18.3.7 12 .7Z"
                />
              </svg>
            </a>
          </nav>
        </div>
      </header>

      <main className="help-page">
        <section className="help-hero" aria-labelledby="help-title">
          <p className="page-kicker">用户文档</p>
          <h1 id="help-title">帮助中心</h1>
          <p className="help-hero-copy">
            按你实际要完成的事情划分成六个部分：在平台上推进工作、用 MCP 接入外部模型、用 ht 命令行同步项目、配置项目、安装客户端、运行 Linux Worker。
            每一部分都写明前置条件、操作步骤、字段含义和做不到的边界。
          </p>
          <label className="help-search">
            <Search aria-hidden="true" size={18} strokeWidth={1.8} />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索：ht doctor、Pool Token、MCP 凭据、里程碑…"
              aria-label="搜索帮助文档"
            />
          </label>
          <p className="help-count">
            {trimmedQuery.length === 0 ? "6 个划分 · 完整文档" : `匹配 ${visibleCount} 个划分`}
          </p>
        </section>

        <div className="help-content">
          <aside className="help-sidebar glass-panel" aria-label="文档目录">
            <strong>文档目录</strong>
            <ol>
              {matches.map(({ division, matched }, index) => (
                <li key={`toc:${division.id}`} hidden={!matched}>
                  <a href={`#${division.id}`}>
                    <span>{String(index + 1).padStart(2, "0")}</span>
                    {division.title}
                  </a>
                  {division.sections.filter((section) => TOC_SECTION_IDS.has(section.id)).length > 0 ? (
                    <ol className="help-sidebar__sub">
                      {division.sections.filter((section) => TOC_SECTION_IDS.has(section.id)).map((section) => (
                        <li key={`toc:${division.id}:${section.id}`} hidden={!matched}>
                          <a href={`#${section.id}`}><span>·</span>{section.title}</a>
                          {section.blocks.some((block) => block.kind === "menu") ? (
                            <ol className="help-sidebar__sub help-sidebar__sub--menu">
                              {section.blocks.flatMap((block) =>
                                block.kind === "menu"
                                  ? [
                                      <li key={`toc:${block.id}`} hidden={!matched}>
                                        <a href={`#${block.id}`}><span>·</span>{block.title}</a>
                                      </li>,
                                    ]
                                  : [],
                              )}
                            </ol>
                          ) : null}
                        </li>
                      ))}
                    </ol>
                  ) : null}
                </li>
              ))}
            </ol>
          </aside>

          <div className="help-doc glass-panel">
            <p className="help-empty" hidden={visibleCount > 0}>
              没有匹配的内容。换一个关键词，或清空搜索查看全部六个划分。
            </p>
            {matches.map(({ division, matched }, index) => (
              <DivisionArticle
                key={division.id}
                division={division}
                index={index}
                hidden={!matched}
              />
            ))}
          </div>
        </div>
      </main>

      <footer className="help-footer">
        <span>HumanThread · 用户文档</span>
        <Link href="/">首页</Link>
        <Link href="/login?redirectTo=%2Fdashboard">工作台</Link>
        <a href={sourceRepositoryUrl} target="_blank" rel="noreferrer noopener">GitHub</a>
      </footer>
    </div>
  );
}
