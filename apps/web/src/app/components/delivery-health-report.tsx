import Link from "next/link";
import type { ReactNode } from "react";
import type { DeliveryHealthReportData } from "../../lib/workbench/workbench-delivery-health-report";
import { MotionReveal } from "./motion-reveal";

function metricValue(value: number | null, suffix = "") { return value === null ? "数据不足" : `${value}${suffix}`; }

export function buildDeliveryHealthTaskHref(input: { spaceKey: string; projectId?: string; relation: "blocked" | "completed" | "overdue" }) {
  const params = new URLSearchParams({ spaceKey: input.spaceKey });
  if (input.projectId) params.set("project", input.projectId);
  params.set("relation", input.relation);
  return `/tasks?${params.toString()}`;
}

function formatWait(hours: number | null) {
  if (hours === null) return "数据不足";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)}h`;
}

function healthLabel(health: string) {
  if (health === "blocked") return "已阻塞";
  if (health === "at_risk") return "需关注";
  return "正常";
}

// Geometry for the reviewed throughput chart: 720x220 viewBox, a left axis
// gutter, completed area + line with markers, and blocker bars on the floor.
function trendGeometry(report: DeliveryHealthReportData) {
  if (report.trend.state !== "ready" || report.trend.points.length === 0) return null;
  const points = report.trend.points;
  const width = 720;
  const height = 220;
  const left = 34;
  const right = 702;
  const top = 14;
  const floor = 192;
  const max = Math.max(1, ...points.flatMap((point) => [point.completed, point.blockers]));
  const step = points.length > 1 ? (right - left) / (points.length - 1) : 0;
  const at = (index: number) => left + index * step;
  const y = (value: number) => floor - (value / max) * (floor - top);
  const line = points.map((point, index) => `${at(index).toFixed(1)},${y(point.completed).toFixed(1)}`).join(" L");
  const area = `M${left.toFixed(1)},${y(points[0]!.completed).toFixed(1)} L${line} L${right.toFixed(1)},${floor.toFixed(1)} L${left.toFixed(1)},${floor.toFixed(1)} Z`;
  const completedLine = `M${line}`;
  const barWidth = 18;
  return {
    width,
    height,
    left,
    right,
    floor,
    completed: points,
    area,
    completedLine,
    max,
    gridLines: [floor, (floor + top) / 2, top],
    bars: points.map((point, index) => ({
      key: point.label,
      x: Math.min(right - barWidth, Math.max(left - barWidth / 2, at(index) - barWidth / 2)),
      height: Math.max(3.2, (point.blockers / max) * (floor - top)),
      label: point.label,
      x0: at(index),
    })),
  };
}

// The reviewed report is a single analyst surface: one control row, one KPI
// band, a wide throughput chart, a two-up breakdown and a ranked action list.
export function DeliveryHealthReport({ report, selectedSpaceKey, selectedProjectId, controls }: { report: DeliveryHealthReportData; selectedSpaceKey: string; selectedProjectId?: string; controls?: ReactNode }) {
  const automation = report.metrics.automationSuccess;
  const outcome = report.metrics.automationOutcome;
  const outcomeTotal = Math.max(1, outcome.total);
  const successRate = automation.state === "known" ? automation.rate : null;
  const trend = trendGeometry(report);
  const blockedTaskSummary = report.projects.find((project) => project.blockedTaskCount > 0);
  const spaceQuery = selectedSpaceKey === "all" ? "" : `?space=${encodeURIComponent(selectedSpaceKey)}`;
  const scopedProjectHref = (projectId: string) => {
    const params = new URLSearchParams();
    if (selectedSpaceKey !== "all") params.set("space", selectedSpaceKey);
    params.set("project", projectId);
    params.set("range", report.range);
    return `/reports?${params.toString()}`;
  };

  return (
    <MotionReveal motionKey={`delivery:${report.range}:${report.generatedAt.toISOString()}`}>
      <section className="dashboard-view-panel dashboard-report-workspace" data-report-workspace="" aria-label="交付健康报表">
        {controls}
        <section className="dashboard-report-kpi" data-report-kpi="" aria-label="关键指标">
          <article className="dashboard-report-kpi__item" data-kpi="completion">
            <span className="dashboard-report-kpi__label">任务完成率</span>
            <strong>{report.metrics.completionRate === null ? "—" : `${report.metrics.completionRate}%`}</strong>
            <span className="dashboard-report-kpi__delta" data-tone="positive">{report.metrics.completedTasks} 个已完成</span>
            <small>统计范围 {report.range}</small>
          </article>
          <article className="dashboard-report-kpi__item" data-kpi="loop">
            <span className="dashboard-report-kpi__label">Loop 成功率</span>
            <strong>{successRate === null ? "—" : `${successRate}%`}</strong>
            <span className="dashboard-report-kpi__delta" data-tone="positive">{automation.state === "known" ? `${automation.succeeded} / ${automation.total} 成功` : automation.label}</span>
            <small>仅统计已结束运行</small>
          </article>
          <article className="dashboard-report-kpi__item" data-kpi="wait">
            <span className="dashboard-report-kpi__label">人工门禁等待</span>
            <strong>{formatWait(report.metrics.humanWaitMedianAgeHours)}</strong>
            <span className="dashboard-report-kpi__delta" data-tone="positive">中位等待时长</span>
            <small>待审批 {outcome.waiting} 条</small>
          </article>
          <article className="dashboard-report-kpi__item" data-kpi="blocked">
            <span className="dashboard-report-kpi__label">阻塞任务</span>
            <strong>{report.metrics.overdueTasks}</strong>
            <span className="dashboard-report-kpi__delta" data-tone={blockedTaskSummary ? "red" : "positive"}>
              {blockedTaskSummary ? `${blockedTaskSummary.name} 有阻塞` : "当前无逾期"}
            </span>
            <small>中位阻塞 {formatWait(report.metrics.blockerMedianAgeHours)}</small>
          </article>
        </section>
        <section className="dashboard-report-chart dashboard-report-chart--wide" data-report-chart="throughput">
          <header>
            <div>
              <h2>交付吞吐</h2>
              <small>完成与阻塞趋势</small>
            </div>
            <div className="dashboard-report-legend">
              <span data-series="completed">完成</span>
              <span data-series="blocked">阻塞</span>
            </div>
          </header>
          <div className="dashboard-report-chart__frame">
            {trend ? (
              <svg className="dashboard-report-chart__svg" viewBox={`0 0 ${trend.width} ${trend.height}`} role="img" aria-label="交付吞吐趋势：完成与阻塞">
                <defs>
                  <linearGradient id="report-completed-fill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="rgba(9,105,218,0.28)" />
                    <stop offset="100%" stopColor="rgba(9,105,218,0.02)" />
                  </linearGradient>
                </defs>
                {trend.gridLines.map((gridY, index) => (
                  <g key={gridY}>
                    <line x1={trend.left} y1={gridY} x2={trend.right} y2={gridY} stroke="var(--line)" strokeDasharray="2 4" />
                    <text x={trend.left - 8} y={gridY + 3} textAnchor="end" fontSize="10.5" fill="var(--muted)">
                      {index === 0 ? 0 : index === 1 ? Math.round(trend.max / 2) : trend.max}
                    </text>
                  </g>
                ))}
                <path d={trend.area} fill="url(#report-completed-fill)" />
                <path d={trend.completedLine} fill="none" stroke="var(--blue)" strokeWidth="2" />
                {trend.completed.map((point) => (
                  <circle key={point.label} cx={trend.bars.find((bar) => bar.key === point.label)?.x0 ?? trend.left} cy={trend.gridLines[0]! - (point.completed / trend.max) * (trend.gridLines[0]! - trend.gridLines[2]!)} r="3" fill="#fff" stroke="var(--blue)" strokeWidth="2" />
                ))}
                {trend.bars.map((bar) => (
                  <rect key={bar.key} x={bar.x} y={trend.floor - bar.height} width="18" height={bar.height} rx="2" fill="rgba(207,34,46,0.34)" />
                ))}
                {trend.bars.map((bar) => (
                  <text key={`${bar.key}-label`} x={bar.x0} y="212" textAnchor="middle" fontSize="10.5" fill="var(--muted)">{bar.label}</text>
                ))}
              </svg>
            ) : (
              <p className="dashboard-task-empty">
                {report.trend.state === "insufficient" ? report.trend.message : "数据不足，暂不展示趋势"}
              </p>
            )}
          </div>
        </section>
        <div className="dashboard-report-grid">
          <section className="dashboard-report-chart" data-report-chart="loops">
            <header>
              <div>
                <h2>Loop 结果分布</h2>
                <small>按运行结果拆分</small>
              </div>
            </header>
            <div className="dashboard-report-outcome">
              <p className="dashboard-report-outcome__rate">
                <strong>{successRate === null ? "—" : `${successRate}%`}</strong>
                <span>成功率 · {automation.state === "known" ? automation.total : 0} 次运行</span>
              </p>
              <div className="dashboard-report-outcome__bar" role="img" aria-label="Loop 结果分布">
                <span data-tone="positive" style={{ width: `${(outcome.succeeded / outcomeTotal) * 100}%` }} title={`成功 ${outcome.succeeded}`} />
                <span data-tone="amber" style={{ width: `${(outcome.waiting / outcomeTotal) * 100}%` }} title={`等待审批 ${outcome.waiting}`} />
                <span data-tone="red" style={{ width: `${(outcome.failed / outcomeTotal) * 100}%` }} title={`失败 ${outcome.failed}`} />
              </div>
              <dl className="dashboard-report-outcome__legend">
                <div><dt>成功</dt><dd>{outcome.succeeded}</dd></div>
                <div><dt>等待审批</dt><dd>{outcome.waiting}</dd></div>
                <div><dt>失败</dt><dd>{outcome.failed}</dd></div>
              </dl>
            </div>
          </section>
          <section className="dashboard-report-chart" data-report-chart="projects">
            <header>
              <div>
                <h2>项目进度对比</h2>
                <small>按完成度排序</small>
              </div>
            </header>
            {report.projects.length === 0 ? (
              <p className="dashboard-task-empty">当前范围内没有项目数据。</p>
            ) : (
              <div className="dashboard-report-projects">
                {report.projects.map((project) => (
                  <Link key={project.id} className="dashboard-report-projects__row" href={scopedProjectHref(project.id)}>
                    <span className="dashboard-report-projects__name">
                      <strong>{project.name}</strong>
                      <small>{healthLabel(project.health)} · 开放 {project.openTaskCount} · 逾期 {project.overdueTaskCount}</small>
                    </span>
                    <span className="dashboard-report-projects__bar">
                      <span className="dashboard-progress"><i style={{ width: `${project.stageProgress.percent}%` }} /></span>
                      <em>{project.stageProgress.percent}%</em>
                    </span>
                  </Link>
                ))}
              </div>
            )}
          </section>
        </div>
        <section className="dashboard-report-chart dashboard-report-chart--wide" data-report-chart="actions">
          <header>
            <div>
              <h2>行动建议</h2>
              <small>按影响排序，附判断依据</small>
            </div>
            <Link className="dashboard-filter-button" href={`/tasks${spaceQuery ? `${spaceQuery}&relation=blocked` : "?relation=blocked"}`}>
              查看阻塞任务
            </Link>
          </header>
          {report.insights.length === 0 ? (
            <p className="dashboard-task-empty">当前没有需要立即处理的风险。</p>
          ) : (
            <ol className="dashboard-report-actions">
              {report.insights.map((item, index) => (
                <li key={item.label} data-tone={item.tone === "default" ? "neutral" : item.tone}>
                  <span className="dashboard-report-actions__rank">{index + 1}</span>
                  <span className="dashboard-report-actions__body">
                    <strong>{item.label}</strong>
                    <small>{item.count} 项待处理</small>
                  </span>
                  <Link className="dashboard-report-actions__owner" href={item.href}>查看</Link>
                  <span className="dashboard-report-actions__impact">{item.tone === "danger" ? "高" : item.tone === "warning" ? "中" : "低"}</span>
                </li>
              ))}
            </ol>
          )}
        </section>
      </section>
    </MotionReveal>
  );
}
