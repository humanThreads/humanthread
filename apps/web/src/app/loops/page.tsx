import Link from "next/link";
import { ChevronRight, ExternalLink, Search } from "lucide-react";
import { getWorkbenchCompanyFilters } from "../../lib/workbench/workbench-companies";
import { getWorkbenchShellLoginProps } from "../../lib/workbench/workbench-avatar";
import { requireWorkbenchIdentity } from "../../lib/workbench/workbench-route-auth";
import {
  PROJECT_SPACE_SEARCH_PARAM,
  WORKBENCH_SPACE_COOKIE,
  getSingleWorkbenchSearchParam,
  getWorkbenchSelectedSpaceFilter,
  type WorkbenchSearchParams,
} from "../../lib/workbench/workbench-space-filters";
import { listLoopDefinitionsForUser } from "../../lib/orchestration/loop-product-read-model";
import {
  countActiveLoopRuns,
  formatLoopRunDuration,
  listLoopRunsForSpaces,
  summarizeLoopRunsForSpaces,
  type LoopRunListStatus,
} from "../../lib/orchestration/loop-run-list";
import { WorkbenchShell } from "../components/workbench-shell";
import { Callout, EmptyState } from "../components/workbench-ui";
import { LoopRunRow } from "./loop-run-row";

export const dynamic = "force-dynamic";
export const LOOP_LIBRARY_PAGE_TITLE = "Loop 历史（只读）";
export const LOOP_LIBRARY_ACTION_LABEL = "编辑 Loop";
export const LOOP_SCOPE_SEARCH_PARAM = "scope";
export const LOOP_TAB_SEARCH_PARAM = "tab";
export const LOOP_RUN_STATUS_SEARCH_PARAM = "runStatus";
export const LOOP_RUN_QUERY_SEARCH_PARAM = "runQuery";
export const LOOP_RUN_PAGE_SEARCH_PARAM = "runPage";

export type LoopCenterTab = "definitions" | "runs";

export function parseRequestedLoopScope(value: string | undefined): "task" | "project" | null {
  return value === "task" || value === "project" ? value : null;
}

export function parseRequestedLoopTab(value: string | undefined): LoopCenterTab {
  return value === "runs" ? "runs" : "definitions";
}

export function parseRequestedRunStatus(value: string | undefined): LoopRunListStatus {
  return value === "running" || value === "succeeded" || value === "failed" || value === "waiting" ? value : "all";
}

type LoopSummary = {
  id: string;
  name: string;
  description: string | null;
  status: string;
  draftRevision: number | null;
  latestVersion: number | null;
  scope: "task" | "project";
  origin: "space" | "platform";
};

type LoopDefinitionRecord = {
  id: string;
  [key: string]: unknown;
};

type LoopDefinitionLoadResult =
  | { ok: true; definitions: LoopDefinitionRecord[] }
  | { ok: false };

export async function loadLoopDefinitionsForSpaces({
  userId,
  spaceIds,
  scope = "task",
  listDefinitions = listLoopDefinitionsForUser,
}: {
  userId: string;
  spaceIds: string[];
  scope?: "task" | "project";
  listDefinitions?: (input: { userId: string; spaceId: string }) => Promise<LoopDefinitionRecord[]>;
}): Promise<LoopDefinitionLoadResult> {
  try {
    const definitionGroups = await Promise.all(spaceIds.map((spaceId) => (
      listDefinitions({ userId, spaceId })
    )));
    return {
      ok: true,
      definitions: dedupeDefinitions(definitionGroups.flat()).filter((definition) => (
        (definition.scope === "project" ? "project" : "task") === scope
      )),
    };
  } catch {
    return { ok: false };
  }
}

export default async function LoopsPage({
  searchParams,
}: { searchParams?: Promise<WorkbenchSearchParams> } = {}) {
  const raw = await searchParams;
  const { session, cookieStore } = await requireWorkbenchIdentity("/loops");
  const filters = await getWorkbenchCompanyFilters({ userId: session.context.userId });
  const selected = getWorkbenchSelectedSpaceFilter({
    filters,
    searchParamValue: getSingleWorkbenchSearchParam(raw, PROJECT_SPACE_SEARCH_PARAM),
    cookieValue: cookieStore.get(WORKBENCH_SPACE_COOKIE)?.value,
  });
  const scopedFilters = selected.spaceId
    ? [selected]
    : filters.filter((filter) => Boolean(filter.spaceId));
  const scopeParam = getSingleWorkbenchSearchParam(raw, LOOP_SCOPE_SEARCH_PARAM);
  const requestedScope = parseRequestedLoopScope(scopeParam);
  const definitionsPromise = (async () => {
    let scope: "task" | "project" = requestedScope ?? "task";
    let loadResult = await loadLoopDefinitionsForSpaces({
      userId: session.context.userId,
      spaceIds: scopedFilters.map((filter) => filter.spaceId as string),
      scope,
    });
    // Platform projects may be the only available definitions in a Space. Keep
    // the default entry useful by showing them without requiring a hidden tab
    // switch; an explicit ?scope=task still preserves the requested filter.
    if (!requestedScope && loadResult.ok && loadResult.definitions.length === 0) {
      const projectResult = await loadLoopDefinitionsForSpaces({
        userId: session.context.userId,
        spaceIds: scopedFilters.map((filter) => filter.spaceId as string),
        scope: "project",
      });
      if (projectResult.ok && projectResult.definitions.length > 0) {
        scope = "project";
        loadResult = projectResult;
      }
    }
    return { scope, loadResult };
  })();
  const tab = parseRequestedLoopTab(getSingleWorkbenchSearchParam(raw, LOOP_TAB_SEARCH_PARAM));
  const runStatus = parseRequestedRunStatus(getSingleWorkbenchSearchParam(raw, LOOP_RUN_STATUS_SEARCH_PARAM));
  const runQuery = getSingleWorkbenchSearchParam(raw, LOOP_RUN_QUERY_SEARCH_PARAM) ?? "";
  const requestedRunPage = Number.parseInt(getSingleWorkbenchSearchParam(raw, LOOP_RUN_PAGE_SEARCH_PARAM) ?? "1", 10);
  const loopRunHref = ({ page }: { page: number }) => {
    const params = new URLSearchParams();
    params.set(LOOP_TAB_SEARCH_PARAM, "runs");
    if (runStatus !== "all") params.set(LOOP_RUN_STATUS_SEARCH_PARAM, runStatus);
    if (runQuery) params.set(LOOP_RUN_QUERY_SEARCH_PARAM, runQuery);
    if (page > 1) params.set(LOOP_RUN_PAGE_SEARCH_PARAM, String(page));
    return `/loops?${params.toString()}`;
  };
  const [{ scope, loadResult }, runPage, runSummary] = await Promise.all([
    definitionsPromise,
    listLoopRunsForSpaces({
      spaceIds: scopedFilters.map((filter) => filter.spaceId as string),
      status: runStatus,
      query: runQuery,
      page: Number.isFinite(requestedRunPage) ? requestedRunPage : 1,
    }),
    summarizeLoopRunsForSpaces({
      spaceIds: scopedFilters.map((filter) => filter.spaceId as string),
    }),
  ]);
  const definitions = loadResult.ok ? loadResult.definitions.map(toLoopSummary) : [];
  const runs = runPage.items;
  // The tab badge answers "what is still moving?": in-flight plus waiting runs.
  const activeRunCount = countActiveLoopRuns(runSummary);
  const successRate = runSummary.succeeded + runSummary.failed > 0
    ? Math.round((runSummary.succeeded / (runSummary.succeeded + runSummary.failed)) * 100)
    : null;
  const queryValue = getSingleWorkbenchSearchParam(raw, "q") ?? "";
  const filteredDefinitions = queryValue
    ? definitions.filter((definition) => `${definition.name} ${definition.description ?? ""}`.toLowerCase().includes(queryValue.trim().toLowerCase()))
    : definitions;
  const activeCount = definitions.filter((definition) => definition.latestVersion !== null).length;
  const draftCount = definitions.filter((definition) => definition.latestVersion === null || (definition.draftRevision ?? 0) > definition.latestVersion).length;
  const taskScopeCount = definitions.filter((definition) => definition.scope === "task").length;
  const projectScopeCount = definitions.filter((definition) => definition.scope === "project").length;

  return (
    <WorkbenchShell
      activeKey="team"
      title={LOOP_LIBRARY_PAGE_TITLE}
      loginEmail={session.loginEmail}
      selectedSpaceKey={selected.key}
      spaceFilters={filters}
      actions={<Link className="dashboard-secondary-button" href="/team">进入智能团队</Link>}
      {...getWorkbenchShellLoginProps(session)}
    >
      <Callout title="Loop 已退役，这里只保留历史">
        Loop 定义和运行记录仅供追溯，不再作为新工作入口。请到 <Link href="/team">智能团队</Link> 使用专业角色、团队成员和智能员工。
      </Callout>
      <div className="dashboard-tabs" role="tablist" aria-label="Loop 历史视图">
        <Link className={tab === "definitions" ? "is-active" : undefined} aria-current={tab === "definitions" ? "page" : undefined} href="/loops" role="tab" aria-selected={tab === "definitions"}>历史定义<em>{definitions.length}</em></Link>
        <Link className={tab === "runs" ? "is-active" : undefined} aria-current={tab === "runs" ? "page" : undefined} href={`/loops?${LOOP_TAB_SEARCH_PARAM}=runs`} role="tab" aria-selected={tab === "runs"} aria-label={`运行记录，进行中与等待确认 ${activeRunCount} 条`}>历史运行<em>{activeRunCount}</em></Link>
      </div>
      <div className="dashboard-tab-panels">
        {tab === "definitions" ? (
          <section className="dashboard-tab-panel" role="tabpanel" aria-label="定义与发布">
        <section className="dashboard-view-panel dashboard-loop-definitions" data-loop-definitions="" aria-label="Loop 定义列表">
          <dl className="dashboard-loop-metrics">
            <div data-loop-definition-metric="definitions">
              <dt>Loop 定义</dt>
              <dd>{definitions.length}</dd>
              <small>{scope === "project" ? "项目级流程" : "任务级流程"}</small>
            </div>
            <div data-loop-definition-metric="active">
              <dt>已启用</dt>
              <dd>{activeCount}</dd>
              <small>已有发布版本</small>
            </div>
            <div data-loop-definition-metric="drafts">
              <dt>待发布草稿</dt>
              <dd>{draftCount}</dd>
              <small>草稿版本领先于最新版本</small>
            </div>
            <div data-loop-definition-metric="scope">
              {scope === "task"
                ? <><dt>切换到项目级</dt><dd>{projectScopeCount}</dd><small>另有项目 Loop</small></>
                : <><dt>切换到任务级</dt><dd>{taskScopeCount}</dd><small>另有任务 Loop</small></>}
            </div>
          </dl>
          <div className="dashboard-loop-definitions__filters">
            <div className="dashboard-filter-row" data-loop-definition-filter="">
              <Link href="/loops" className={requestedScope === null ? "is-active" : undefined} aria-current={requestedScope === null ? "true" : undefined}>全部</Link>
              {(["task", "project"] as const).map((candidate) => (
                <Link
                  key={candidate}
                  href={`/loops?${LOOP_SCOPE_SEARCH_PARAM}=${candidate}`}
                  className={scope === candidate ? "is-active" : undefined}
                  aria-current={scope === candidate ? "true" : undefined}
                >
                  {candidate === "task" ? "任务 Loop" : "项目 Loop"}
                </Link>
              ))}
            </div>
            <div className="dashboard-loop-definitions__actions">
              <form action="/loops" method="get" role="search">
                {scopeParam ? <input type="hidden" name={LOOP_SCOPE_SEARCH_PARAM} value={scopeParam} /> : null}
                <label className="dashboard-field dashboard-field--compact dashboard-field--search">
                  <Search aria-hidden="true" />
                  <input type="search" name="q" defaultValue={queryValue} placeholder="搜索 Loop、项目或负责人" aria-label="搜索 Loop" />
                </label>
              </form>
              {null}
            </div>
          </div>
          {!loadResult.ok ? (
            <Callout title="Loop 数据暂不可用">
              Loop 存储正在初始化，请稍后刷新页面。
            </Callout>
          ) : definitions.length === 0 ? (
            <EmptyState
              title="当前 Space 还没有 Loop"
              description="Loop 定义创建后会在这里管理草稿、当前激活状态和项目绑定。"
            />
          ) : (
            <ol className="dashboard-loop-definition-list">
              {filteredDefinitions.map((definition) => (
                <li key={definition.id} className="dashboard-loop-definition">
                  <Link className="dashboard-loop-definition__main" href={`/loops/${encodeURIComponent(definition.id)}`} aria-label={`${definition.origin === "platform" ? "查看" : "编辑"} Loop ${definition.name}`}>
                    <span className="dashboard-loop-definition__name">
                      <strong>{definition.name}</strong>
                      <small>{definition.description ?? "未填写说明"}</small>
                    </span>
                    <span className="dashboard-loop-definition__scope">
                      <strong>{definition.scope === "project" ? "项目 Loop" : "任务 Loop"}</strong>
                      <small>{definition.scope === "project" ? "项目级流程" : "任务级子流程"}</small>
                    </span>
                    <span className={definition.latestVersion === null ? "dashboard-status dashboard-status--amber" : "dashboard-status dashboard-status--positive"}>
                      {definition.latestVersion === null ? "仅草稿" : "已启用"}
                    </span>
                    <span className="dashboard-loop-definition__version">
                      <strong>{definition.draftRevision === null ? "—" : `草稿 r${definition.draftRevision}`}</strong>
                      <small>草稿</small>
                    </span>
                    <span className="dashboard-loop-definition__version">
                      <strong>{definition.latestVersion === null ? "—" : `v${definition.latestVersion}`}</strong>
                      <small>最新</small>
                    </span>
                    <span className="dashboard-loop-definition__binding">
                      <strong>{definition.origin === "platform" ? "平台内置" : "当前 Space"}</strong>
                      <small>{definition.status}</small>
                    </span>
                    <ChevronRight aria-hidden="true" />
                  </Link>
                </li>
              ))}
            </ol>
          )}
          <p className="dashboard-loop-list__foot">
            {loadResult.ok ? `共 ${definitions.length} 个定义 · 显示 ${filteredDefinitions.length} 个` : "共 0 个定义 · 显示 0 个"}
          </p>
        </section>          </section>
        ) : (
          <section className="dashboard-tab-panel" role="tabpanel" aria-label="运行记录">
            <section className="dashboard-view-panel dashboard-loop-runs" data-loop-runs="" aria-label="Loop 运行记录">
              <dl className="dashboard-loop-metrics">
                <div data-loop-metric="total">
                  <dt>运行记录</dt>
                  <dd>{runSummary.total}</dd>
                  <small>运行中 {runSummary.running}</small>
                </div>
                <div data-loop-metric="success">
                  <dt>成功率</dt>
                  <dd>{successRate === null ? "—" : `${successRate}%`}</dd>
                  <small>成功 {runSummary.succeeded} · 失败 {runSummary.failed}</small>
                </div>
                <div data-loop-metric="waiting">
                  <dt>等待确认</dt>
                  <dd>{runSummary.waiting}</dd>
                  <small>人工门禁阻塞</small>
                </div>
                <div data-loop-metric="duration">
                  <dt>平均耗时</dt>
                  <dd>{runSummary.averageDurationMs === null ? "—" : formatLoopRunDuration(new Date(0), new Date(runSummary.averageDurationMs))}</dd>
                  <small>仅统计已结束运行</small>
                </div>
              </dl>
              <div className="dashboard-loop-runs__filters" data-loop-run-filters="">
                <div className="dashboard-filter-row" data-loop-run-filter="">
                  {([
                    ["all", "全部"],
                    ["running", "运行中"],
                    ["succeeded", "成功"],
                    ["failed", "失败"],
                    ["waiting", "等待确认"],
                  ] as const).map(([key, label]) => (
                    <Link
                      key={key}
                      href={`/loops?${LOOP_TAB_SEARCH_PARAM}=runs${key === "all" ? "" : `&${LOOP_RUN_STATUS_SEARCH_PARAM}=${key}`}`}
                      className={runStatus === key ? "is-active" : undefined}
                      aria-current={runStatus === key ? "true" : undefined}
                    >
                      {label}
                      <em>{key === "all" ? runSummary.total : key === "running" ? runSummary.running : key === "succeeded" ? runSummary.succeeded : key === "failed" ? runSummary.failed : runSummary.waiting}</em>
                    </Link>
                  ))}
                </div>
                <form action="/loops" method="get" role="search">
                  <input type="hidden" name={LOOP_TAB_SEARCH_PARAM} value="runs" />
                  {runStatus === "all" ? null : <input type="hidden" name={LOOP_RUN_STATUS_SEARCH_PARAM} value={runStatus} />}
                  <label className="dashboard-field dashboard-field--compact dashboard-field--search">
                    <Search aria-hidden="true" />
                    <input type="search" name={LOOP_RUN_QUERY_SEARCH_PARAM} defaultValue={runQuery} placeholder="搜索 Loop、Run、任务" aria-label="搜索运行" />
                  </label>
                </form>
              </div>
              {runs.length === 0 ? (
                <EmptyState
                  title="当前筛选下没有运行记录"
                  description={runPage.page > 1 ? "这一页没有记录；可以返回上一页或调整状态筛选。" : "Loop 触发后运行会在这里出现；可以调整状态筛选或切换回定义与发布。"}
                />
              ) : (
                <ol className="dashboard-loop-run-list">
                  {runs.map((run) => (
                    <LoopRunRow key={run.id} run={run} />
                  ))}
                </ol>
              )}
              <footer className="dashboard-loop-runs__foot">
                <span>本页 {runs.length} 条 · 共 {runPage.total} 条 · 第 {runPage.page} / {runPage.pageCount} 页</span>
                <div className="dashboard-loop-runs__pager">
                  <Link
                    className={runPage.hasPreviousPage ? "dashboard-secondary-button" : "dashboard-secondary-button is-disabled"}
                    href={loopRunHref({ page: Math.max(1, runPage.page - 1) })}
                    aria-disabled={!runPage.hasPreviousPage}
                  >
                    上一页
                  </Link>
                  <Link
                    className={runPage.hasNextPage ? "dashboard-secondary-button" : "dashboard-secondary-button is-disabled"}
                    href={loopRunHref({ page: Math.min(runPage.pageCount, runPage.page + 1) })}
                    aria-disabled={!runPage.hasNextPage}
                  >
                    下一页
                  </Link>
                </div>
              </footer>
            </section>
          </section>
        )}
      </div>

    </WorkbenchShell>
  );
}

function dedupeDefinitions(definitions: LoopDefinitionRecord[]) {
  return [...new Map(definitions.map((definition) => [definition.id, definition])).values()];
}

function toLoopSummary(value: { id: string; [key: string]: unknown }): LoopSummary {
  const latest = value.latestPublishedVersion;
  return {
    id: value.id,
    name: typeof value.name === "string" ? value.name : "未命名 Loop",
    description: typeof value.description === "string" ? value.description : null,
    status: typeof value.status === "string" ? value.status : "draft",
    draftRevision: typeof value.draftRevision === "number" ? value.draftRevision : null,
    latestVersion: latest && typeof latest === "object" && typeof Reflect.get(latest, "versionNumber") === "number"
      ? Reflect.get(latest, "versionNumber") as number
      : null,
    scope: value.scope === "project" ? "project" : "task",
    origin: value.origin === "platform" ? "platform" : "space",
  };
}

