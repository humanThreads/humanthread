import { ArrowRight, CircleHelp } from "lucide-react";
import Link from "next/link";
import "./public-home.css";
import { PublicShotGallery, type PublicShot } from "./public-shot-gallery";
import { resolveSourceRepositoryUrl } from "../../lib/workbench/workbench-source-repository";

export {
  DEFAULT_SOURCE_REPOSITORY_URL,
  SOURCE_REPOSITORY_ENV_KEY,
  resolveSourceRepositoryUrl,
} from "../../lib/workbench/workbench-source-repository";

export const HOME_PRIMARY_CTA_HREF = "/login?redirectTo=%2Fdashboard";
export const HOME_REGISTER_HREF = "/register?redirectTo=%2Fdashboard";
export const HOME_HELP_HREF = "/help";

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

export const PUBLIC_DELIVERY_STAGES = [
  { key: "context", label: "目标与上下文", detail: "需求、文档与规则进入同一条工作线程。" },
  { key: "assigned", label: "Loop 派发", detail: "SOP、责任人、工具与验收条件保持可见。" },
  { key: "running", label: "AI 与人执行", detail: "信息处理与实际动作回到同一条线程。" },
  { key: "approval", label: "人工判断", detail: "需要取舍或授权的节点等待负责人确认。" },
  { key: "recorded", label: "结果与知识", detail: "证据回写项目，成为下一次执行的依据。" },
] as const;

export const PUBLIC_SHOTS: readonly PublicShot[] = [
  {
    key: "workbench",
    label: "工作台首页",
    src: "/media/shots/workbench.png",
    alt: "HumanThread 工作台首页：当前焦点、继续推进与在线会话",
    caption: "工作台首页",
    detail: "当前焦点、今天要处理的动作与在线会话。",
  },
  {
    key: "tasks",
    label: "任务中心",
    src: "/media/shots/tasks.png",
    alt: "任务中心截图",
    caption: "任务中心",
    detail: "按负责人、项目和状态筛选，验收条件留在任务里。",
  },
  {
    key: "loops",
    label: "Loop 运行记录",
    src: "/media/shots/loops.png",
    alt: "Loop 运行记录截图",
    caption: "Loop 运行记录",
    detail: "每次运行的版本、执行目标、状态与耗时。",
  },
  {
    key: "agents",
    label: "Agent 会话",
    src: "/media/shots/agents.png",
    alt: "Agent 会话截图",
    caption: "Agent 会话",
    detail: "执行设备、终端与上下文，控制权可以随时收回。",
  },
  {
    key: "projects",
    label: "项目与里程碑",
    src: "/media/shots/projects.png",
    alt: "项目与里程碑截图",
    caption: "项目与里程碑",
    detail: "阶段、里程碑、风险与负责人集中在一处。",
  },
  {
    key: "documents",
    label: "文档与知识",
    src: "/media/shots/documents.png",
    alt: "文档与知识截图",
    caption: "文档与知识",
    detail: "文档按项目保存并保留版本，审核后可被检索。",
  },
  {
    key: "reports",
    label: "交付报表",
    src: "/media/shots/reports.png",
    alt: "交付报表截图",
    caption: "交付报表",
    detail: "完成率、阻塞与运行结果按周期回看。",
  },
  {
    key: "templates",
    label: "模板目录",
    src: "/media/shots/templates.png",
    alt: "模板目录截图",
    caption: "模板目录",
    detail: "把跑通的流程存成模板，下一次直接复用。",
  },
];

const CAPABILITIES = [
  { title: "项目与里程碑", detail: "目标、负责人、阶段和风险集中记录。", meta: "项目页 · 里程碑" },
  { title: "任务与验收", detail: "人和 Agent 使用同一套 Task 和状态。", meta: "任务页 · 验收证据" },
  { title: "文档与知识", detail: "文档保留版本，知识审核后可检索。", meta: "文档页 · 知识库" },
  { title: "Loop 编排", detail: "节点、门禁和异常路径显式可见。", meta: "Loop 页 · 运行记录" },
  { title: "Agent 与执行端", detail: "模型、工具、设备与 Worker 状态。", meta: "Agent 页 · 在线会话" },
  { title: "MCP 与定时任务", detail: "外部工具接入，按计划启动 Loop。", meta: "凭据 · 定时任务" },
  { title: "报表与复盘", detail: "运行结果与交付节奏可以回看。", meta: "报表页 · 项目健康" },
  { title: "人工门禁", detail: "关键节点等待指定负责人确认。", meta: "审批 · 运行记录" },
] as const;

const SCENARIOS = [
  {
    audience: "研发与交付",
    title: "需求、开发、测试与发布",
    detail: "代码修改、测试证据和发布判断留在同一个任务。",
    flow: "需求 → Task → Loop 执行 → 人工门禁 → 发布",
  },
  {
    audience: "运营与内容",
    title: "周期性整理、生成与审核",
    detail: "定时任务启动 Loop，Worker 处理材料后交人确认。",
    flow: "定时触发 → 取数 → Agent 处理 → 人工确认 → 归档",
  },
  {
    audience: "分析与研究",
    title: "材料整理、归纳与决策支持",
    detail: "多源材料交给 Agent 并行处理，结论由人确认。",
    flow: "材料 → 知识 → Agent 分析 → 负责人确认 → 报告",
  },
] as const;

const CONTROL_POINTS = [
  { title: "运行成功不等于任务完成", detail: "提交验收证据后任务才会关闭。" },
  { title: "平台记录尝试与恢复", detail: "租约、心跳、重试与恢复都有记录。" },
  { title: "人工确认关键节点", detail: "审批页展示产物与讨论再决定。" },
  { title: "权限与版本可复核", detail: "设备、凭据与知识版本保留记录。" },
] as const;

export function PublicHome() {
  const sourceRepositoryUrl = resolveSourceRepositoryUrl() ?? UPSTREAM_REPOSITORY_URL;

  return (
    <div
      className="ht-public-home"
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
          preload="auto"
          poster="/media/thread-process-poster.png"
        >
          <source src="/media/thread-process.mp4" type="video/mp4" />
        </video>
        <div className="process-veil" />
      </div>

      <a className="skip-link" href="#main">跳到主要内容</a>

      <header className="top-shell">
        <div className="top-shell__inner glass-surface">
          <Link className="brand" href="/" aria-label="HumanThread 首页">
            <span className="brand__mark" aria-hidden="true">
              {/* eslint-disable-next-line @next/next/no-img-element -- brand mark is a static svg asset */}
              <img src="/brand/humanthread-mark.svg" alt="" width={30} height={30} />
            </span>
            <span className="brand__name">HumanThread</span>
          </Link>

          <nav className="primary-nav" aria-label="首页导航">
            <a href="#product">产品</a>
            <a href="#workflow">工作方式</a>
            <a href="#capabilities">能力</a>
            <a href="#scenarios">适用场景</a>
            <a href="#control">边界与安全</a>
            <Link href={HOME_HELP_HREF}>帮助中心</Link>
            <a
              className="nav-external"
              href={sourceRepositoryUrl}
              target="_blank"
              rel="noreferrer noopener"
            >
              <GitHubMark />
              GitHub
            </a>
          </nav>

          <div className="account-actions">
            <Link className="nav-utility" href={HOME_HELP_HREF} aria-label="帮助中心">
              <CircleHelp aria-hidden="true" />
            </Link>
            <Link className="nav-login" href={HOME_PRIMARY_CTA_HREF}>登录</Link>
            <Link className="primary-action primary-action--compact" data-tone="primary" href={HOME_PRIMARY_CTA_HREF}>
              进入工作台
              <ArrowRight aria-hidden="true" />
            </Link>
          </div>
        </div>
      </header>

      <main id="main">
        <span id="top" />

        <section className="hero" aria-labelledby="public-home-title">
          <div className="hero__copy">
            <p className="hero__eyebrow">人机协同交付工作台</p>
            <h1 id="public-home-title">HumanThread</h1>
            <p className="hero__statement">让复杂工作沿着一条线程，从目标走到交付</p>
            <p className="hero__body">需求、文档、任务、Agent 执行和人工判断在同一条线程上推进。</p>
            <div className="hero__actions">
              <Link className="primary-action" data-tone="primary" href={HOME_PRIMARY_CTA_HREF}>
                进入工作台
                <ArrowRight aria-hidden="true" />
              </Link>
              <Link className="secondary-action" data-tone="neutral" href={HOME_HELP_HREF}>
                帮助中心
                <CircleHelp aria-hidden="true" />
              </Link>
              <a
                className="secondary-action secondary-action--quiet"
                data-tone="neutral"
                href={sourceRepositoryUrl}
                target="_blank"
                rel="noreferrer noopener"
              >
                GitHub 仓库
                <GitHubMark />
              </a>
            </div>
            <p className="hero__note">AI 提高效率，人保留判断和责任。</p>
            <dl className="hero__facts">
              <div><dt>部署</dt><dd>自托管，内网可用</dd></div>
              <div><dt>许可</dt><dd>AGPL-3.0 开源</dd></div>
              <div><dt>会话</dt><dd>正文只留执行端</dd></div>
            </dl>
          </div>

          <figure className="hero__shot glass-surface">
            {/* eslint-disable-next-line @next/next/no-img-element -- reviewed 3200px product screenshot ships as a static asset */}
            <img
              src="/media/shots/workbench.png"
              alt="HumanThread 工作台首页：当前焦点、继续推进与在线会话"
              width={3200}
              height={2000}
              decoding="async"
            />
            <figcaption>工作台首页 · 当前焦点、进行中的任务与在线会话在同一屏</figcaption>
          </figure>
        </section>

        <section className="product-section" id="product" aria-labelledby="product-title">
          <div className="section-heading">
            <div>
              <p className="section-kicker">产品</p>
              <h2 id="product-title">实际界面，而不是示意图</h2>
            </div>
            <p>切到你要看的那一页，下面是样例里正在使用的工作台。</p>
          </div>
          <PublicShotGallery shots={PUBLIC_SHOTS} />
        </section>

        <section className="flow-section" id="workflow" aria-labelledby="workflow-title">
          <div className="section-heading">
            <div>
              <p className="section-kicker">工作方式</p>
              <h2 id="workflow-title">一条线程上的五个节点</h2>
            </div>
            <p>每个节点都有对应页面和记录，人和 Agent 看同一份状态。</p>
          </div>
          <ol className="flow-list">
            {PUBLIC_DELIVERY_STAGES.map((stage, index) => (
              <li key={stage.key}>
                <span className="flow-index">{String(index + 1).padStart(2, "0")}</span>
                <div>
                  <h3>{stage.label}</h3>
                  <p>{stage.detail}</p>
                </div>
              </li>
            ))}
          </ol>
        </section>

        <section className="capability-section" id="capabilities" aria-labelledby="capability-title">
          <div className="section-heading">
            <div>
              <p className="section-kicker">能力</p>
              <h2 id="capability-title">平台已经具备的能力</h2>
            </div>
            <p>这些能力在 Web、桌面端和 Worker 上都在使用。</p>
          </div>
          <div className="capability-list">
            {CAPABILITIES.map((item) => (
              <article key={item.title}>
                <h3>{item.title}</h3>
                <p>{item.detail}</p>
                <span className="capability-meta">{item.meta}</span>
              </article>
            ))}
          </div>
        </section>

        <section className="scenario-section" id="scenarios" aria-labelledby="scenario-title">
          <div className="section-heading">
            <div>
              <p className="section-kicker">适用场景</p>
              <h2 id="scenario-title">这些工作适合放进同一条线程</h2>
            </div>
            <p>业务系统保留权威数据，HumanThread 负责推进和留痕。</p>
          </div>
          <div className="scenario-list">
            {SCENARIOS.map((scenario) => (
              <article key={scenario.title}>
                <span className="scenario-audience">{scenario.audience}</span>
                <h3>{scenario.title}</h3>
                <p>{scenario.detail}</p>
                <p className="scenario-flow">{scenario.flow}</p>
              </article>
            ))}
          </div>
        </section>

        <section className="control-section" id="control" aria-labelledby="control-title">
          <div className="section-heading">
            <div>
              <p className="section-kicker">边界与安全</p>
              <h2 id="control-title">平台记录状态，人确认下一步</h2>
            </div>
            <p>任务、运行、审批和权限各自留痕，互不替代。</p>
          </div>
          <div className="control-list">
            {CONTROL_POINTS.map((item) => (
              <article key={item.title}>
                <h3>{item.title}</h3>
                <p>{item.detail}</p>
              </article>
            ))}
          </div>
        </section>

        <section className="closing-band" id="start" aria-labelledby="start-title">
          <div className="closing-band__copy">
            <p className="section-kicker">开始</p>
            <h2 id="start-title">先建一个项目，再创建第一个任务</h2>
          </div>
          <div className="closing-band__actions">
            <Link className="primary-action" data-tone="primary" href={HOME_PRIMARY_CTA_HREF}>
              进入工作台
              <ArrowRight aria-hidden="true" />
            </Link>
            <Link className="secondary-action" data-tone="neutral" href={HOME_HELP_HREF}>帮助中心</Link>
          </div>
        </section>
      </main>

      <footer className="site-footer">
        <div className="site-footer__brand">
          {/* eslint-disable-next-line @next/next/no-img-element -- brand mark is a static svg asset */}
          <img src="/brand/humanthread-mark.svg" alt="" width={24} height={24} />
          <span>HumanThread</span>
        </div>
        <p>项目、任务、执行与确认记录</p>
        <Link href={HOME_HELP_HREF}>帮助中心</Link>
        <a
          className="site-footer__github"
          href={sourceRepositoryUrl}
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
