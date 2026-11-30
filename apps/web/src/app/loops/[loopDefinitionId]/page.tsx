import { loopAuthoringGraphSchema } from "@humanthread/orchestration-core";
import { notFound } from "next/navigation";
import { getWorkbenchCompanyFilters } from "../../../lib/workbench/workbench-companies";
import { getWorkbenchShellLoginProps } from "../../../lib/workbench/workbench-avatar";
import { requireWorkbenchSession } from "../../../lib/workbench/workbench-route-auth";
import { readLoopDefinitionEditor } from "../../../lib/orchestration/loop-product-read-model";
import { countActiveLoopRuns, readLoopDefinitionDetailFacts, summarizeLoopRunsForSpaces } from "../../../lib/orchestration/loop-run-list";
import { loadLoopDefinitionsForSpaces } from "../page";
import { LoopEditor } from "../../components/loops/loop-editor";
import { LoopDefinitionGraph } from "../../components/loops/loop-definition-graph";
import { LoopDefinitionLifecycle } from "../../components/loops/loop-definition-lifecycle";
import { WorkbenchShell } from "../../components/workbench-shell";
import { Callout } from "../../components/workbench-ui";
import { ArrowLeft, Pencil } from "lucide-react";
import Link from "next/link";

export const dynamic = "force-dynamic";
export const LOOP_EDITOR_CONTENT_MODE = "workspace" as const;
export const LOOP_DETAIL_CONTENT_MODE = "page" as const;
export const LOOP_EDITOR_PAGE_TITLE = "Loop 图编辑器";
export const LOOP_DETAIL_PAGE_TITLE = "Loop 详情";
export const LOOP_EDITOR_SHOWS_LIFECYCLE = true;
export const LOOP_EDITOR_WORKSPACE_CLASS = "grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)_auto]";
export const LOOP_DEFINITION_DETAIL_TABS = ["nodes", "versions", "bindings"] as const;
export type LoopDefinitionDetailTab = typeof LOOP_DEFINITION_DETAIL_TABS[number];

const NODE_KIND_LABELS: Record<string, string> = {
  start: "入口",
  agent_action: "Agent 节点",
  platform_action: "平台节点",
  condition: "条件分支",
  policy_gate: "自动门禁",
  human_gate: "人工门禁",
  wait_callback: "等待事件",
  subloop_call: "SubLoop 调用",
  end: "终点",
};

export function parseLoopDefinitionDetailTab(value: string | undefined): LoopDefinitionDetailTab {
  return value === "versions" || value === "bindings" ? value : "nodes";
}

export function resolveLoopDefinitionMode(value: string | undefined): "detail" | "edit" {
  return value === "edit" ? "edit" : "detail";
}

/**
 * Resolve the graph shown by the editor. A definition can legitimately have
 * an empty/legacy draft while its active published version is still valid;
 * the active version is the canonical fallback for viewing in that case.
 */
export function resolveLoopEditorGraph(definition: {
  draftGraph: unknown;
  latestPublishedVersion?: unknown;
}) {
  const draft = loopAuthoringGraphSchema.safeParse(definition.draftGraph);
  if (draft.success) return draft;

  if (definition.latestPublishedVersion && typeof definition.latestPublishedVersion === "object" && !Array.isArray(definition.latestPublishedVersion)) {
    const published = loopAuthoringGraphSchema.safeParse(Reflect.get(definition.latestPublishedVersion, "graph"));
    if (published.success) return published;
  }

  return draft;
}

type VersionRow = {
  id: string;
  versionNumber: number;
  status: string | null;
  checksum: string | null;
};

function readVersionRows(versions: readonly unknown[]): VersionRow[] {
  return versions.flatMap((value) => {
    if (!value || typeof value !== "object") return [];
    const id = Reflect.get(value, "id");
    const versionNumber = Reflect.get(value, "versionNumber");
    if (typeof id !== "string" || typeof versionNumber !== "number") return [];
    const status = Reflect.get(value, "status");
    const checksum = Reflect.get(value, "checksum");
    return [{
      id,
      versionNumber,
      status: typeof status === "string" ? status : null,
      checksum: typeof checksum === "string" ? checksum : null,
    }];
  }).sort((left, right) => right.versionNumber - left.versionNumber);
}

function formatDetailTimestamp(value: Date | null): string {
  if (!value) return "未发布";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(value);
}

export default async function LoopDefinitionPage({
  params,
  searchParams,
}: {
  params: Promise<{ loopDefinitionId: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ loopDefinitionId }, resolvedSearchParams] = await Promise.all([params, searchParams ?? Promise.resolve<Record<string, string | string[] | undefined>>({})]);
  const raw: Record<string, string | string[] | undefined> = resolvedSearchParams;
  const requestedPath = `/loops/${encodeURIComponent(loopDefinitionId)}`;
  const { session } = await requireWorkbenchSession(requestedPath);
  const [model, filters] = await Promise.all([
    readLoopDefinitionEditor({ userId: session.context.userId, loopDefinitionId }),
    getWorkbenchCompanyFilters({ userId: session.context.userId }),
  ]);
  if (!model) notFound();
  const graph = resolveLoopEditorGraph(model.definition);
  const definitionName = typeof model.definition.name === "string" ? model.definition.name : "未命名 Loop";
  const description = typeof model.definition.description === "string" ? model.definition.description : null;
  const latestPublishedVersion = model.definition.latestPublishedVersion;
  const publishedVersionNumber = latestPublishedVersion && typeof latestPublishedVersion === "object" && typeof Reflect.get(latestPublishedVersion, "versionNumber") === "number"
    ? Reflect.get(latestPublishedVersion, "versionNumber") as number
    : null;
  const selectedSpace = filters.find((filter) => filter.spaceId === model.definition.spaceId);
  const scopeLabel = model.definition.scope === "project" ? "项目 Loop" : "任务 Loop";
  const originLabel = model.definition.origin === "platform" ? "平台" : "Space";
  const statusKey = typeof model.definition.status === "string" ? model.definition.status : "draft";
  const statusLabel = statusKey === "published" ? "已发布" : statusKey === "archived" ? "已归档" : "草稿";
  const statusTone = statusKey === "published" ? "dashboard-status--positive" : statusKey === "archived" ? "dashboard-status--neutral" : "dashboard-status--amber";
  const rawTab = typeof raw.tab === "string" ? raw.tab : undefined;
  const rawMode = typeof raw.mode === "string" ? raw.mode : undefined;
  const tab = parseLoopDefinitionDetailTab(rawTab);
  const mode = resolveLoopDefinitionMode(rawMode);

  const header = (
    <header className="dashboard-loop-definitions__head">
      <div className="dashboard-loop-definitions__detail-main">
        <Link className="dashboard-icon-button" href="/loops" aria-label="返回定义与发布" title="返回定义与发布"><ArrowLeft aria-hidden="true" /></Link>
        <span>
          <h2>{definitionName}</h2>
          <small>{[scopeLabel, originLabel, description].filter(Boolean).join(" · ")}</small>
        </span>
      </div>
      <div className="dashboard-decision-actions">
        <span className={`dashboard-status ${statusTone}`}>{statusLabel}</span>
        {mode === "detail" ? (
          <Link className="dashboard-secondary-button" href={`/loops/${encodeURIComponent(loopDefinitionId)}?mode=edit`}><Pencil aria-hidden="true" />编辑</Link>
        ) : (
          <Link className="dashboard-secondary-button" href={`/loops/${encodeURIComponent(loopDefinitionId)}`}>返回详情</Link>
        )}
      </div>
    </header>
  );

  if (mode === "edit") {
    return (
      <WorkbenchShell
        activeKey="loops"
        title={LOOP_EDITOR_PAGE_TITLE}
        subtitle=""
        contentMode={LOOP_EDITOR_CONTENT_MODE}
        loginEmail={session.loginEmail}
        {...(selectedSpace ? { selectedSpaceKey: selectedSpace.key } : {})}
        spaceFilters={filters}
        {...getWorkbenchShellLoginProps(session)}
      >
        <div className={LOOP_EDITOR_WORKSPACE_CLASS}>
          <section className="dashboard-loop-definitions">
            {header}
          </section>
          <div className="dashboard-loop-editor-workspace">
            {graph.success ? (
              <LoopEditor initial={{
                definition: {
                  id: model.definition.id,
                  name: definitionName,
                  description,
                  scope: model.definition.scope === "project" ? "project" : "task",
                  origin: model.definition.origin === "platform" ? "platform" : "space",
                  readOnly: model.definition.readOnly === true,
                  activeVersionId: latestPublishedVersion
                    && typeof latestPublishedVersion === "object"
                    && typeof Reflect.get(latestPublishedVersion, "id") === "string"
                    ? Reflect.get(latestPublishedVersion, "id") as string
                    : null,
                },
                graph: graph.data,
                draftRevision: model.draftRevision,
                versions: model.versions,
                subloopOptions: model.subloopOptions,
                platformCaps: model.platformCaps,
              }} />
            ) : (
              <div className="p-5">
                <Callout title="草稿图无法载入">
                  当前草稿不符合受支持的 Loop Graph 结构，需要先通过 API 或数据修复恢复有效结构。
                </Callout>
              </div>
            )}
            <LoopDefinitionLifecycle
              definitionId={model.definition.id}
              draftRevision={model.draftRevision}
              origin={model.definition.origin === "platform" ? "platform" : "space"}
              status={statusKey}
              lifecycle={model.lifecycle}
            />
          </div>
        </div>
      </WorkbenchShell>
    );
  }

  const spaceIds = filters.flatMap((filter) => filter.spaceId ? [filter.spaceId] : []);
  const [facts, runSummary] = await Promise.all([
    readLoopDefinitionDetailFacts(loopDefinitionId),
    summarizeLoopRunsForSpaces({ spaceIds }),
  ]);
  const activeRunCount = countActiveLoopRuns(runSummary);
  // Mirror the Loop center's scope resolution so the tab badge matches the list.
  const requestedScope = model.definition.scope === "project" ? "project" as const : "task" as const;
  const scopedDefinitions = await loadLoopDefinitionsForSpaces({ userId: session.context.userId, spaceIds, scope: requestedScope });
  const fallbackDefinitions = scopedDefinitions.ok && scopedDefinitions.definitions.length === 0 && requestedScope === "task"
    ? await loadLoopDefinitionsForSpaces({ userId: session.context.userId, spaceIds, scope: "project" })
    : null;
  const definitionCount = fallbackDefinitions?.ok
    ? fallbackDefinitions.definitions.length
    : scopedDefinitions.ok ? scopedDefinitions.definitions.length : 0;
  const versionRows = readVersionRows(model.versions);
  const activeVersionId = latestPublishedVersion && typeof latestPublishedVersion === "object" && typeof Reflect.get(latestPublishedVersion, "id") === "string"
    ? Reflect.get(latestPublishedVersion, "id") as string
    : null;
  const nodes = graph.success ? graph.data.nodes : [];
  const edgeCount = graph.success ? graph.data.edges.length : 0;
  const successRate = facts.runTotal === 0 ? null : Math.round((facts.runSucceeded / facts.runTotal) * 100);
  const tabHref = (next: LoopDefinitionDetailTab) => `/loops/${encodeURIComponent(loopDefinitionId)}?tab=${next}`;

  return (
    <WorkbenchShell
      activeKey="loops"
      title={definitionName}
      subtitle=""
      contentMode={LOOP_DETAIL_CONTENT_MODE}
      loginEmail={session.loginEmail}
      {...(selectedSpace ? { selectedSpaceKey: selectedSpace.key } : {})}
      spaceFilters={filters}
      {...getWorkbenchShellLoginProps(session)}
    >
      <div className="dashboard-tabs" role="tablist" aria-label="Loop 中心视图">
        <Link className="is-active" aria-current="page" role="tab" aria-selected href="/loops">定义与发布<em>{definitionCount}</em></Link>
        <Link role="tab" aria-selected={false} aria-label={`运行记录，进行中与等待确认 ${activeRunCount} 条`} href="/loops?tab=runs">运行记录<em>{activeRunCount}</em></Link>
      </div>
      <div className="dashboard-tab-panels">
      <section className="dashboard-tab-panel" role="tabpanel" aria-label="定义与发布">
      <section className="dashboard-view-panel dashboard-loop-definitions">
        {header}
        <dl className="dashboard-loop-facts">
          <div>
            <dt>草稿版本</dt>
            <dd>v{model.draftRevision}<small>{scopeLabel} · {originLabel} 来源</small></dd>
          </div>
          <div>
            <dt>最新版本</dt>
            <dd>{publishedVersionNumber ? `v${publishedVersionNumber}` : "未发布"}<small>{formatDetailTimestamp(facts.latestPublishedAt)}</small></dd>
          </div>
          <div>
            <dt>项目绑定</dt>
            <dd>{facts.bindings.length > 0 ? `${facts.bindings.length} 个项目` : "未绑定"}<small>{facts.bindings[0]?.projectName ?? "绑定在项目设置的 Loop 配置中完成"}</small></dd>
          </div>
          <div>
            <dt>运行表现</dt>
            <dd>{successRate === null ? "暂无运行" : `成功率 ${successRate}%`}<small>累计 {facts.runTotal} 次运行 · {versionRows.length} 个版本</small></dd>
          </div>
        </dl>
        <div className="dashboard-loop-definition__tabs" role="tablist" aria-label="定义详情">
          {([["nodes", "节点", nodes.length], ["versions", "版本", versionRows.length], ["bindings", "绑定", facts.bindings.length]] as const).map(([key, label, count]) => (
            <Link key={key} role="tab" aria-selected={tab === key} className={tab === key ? "is-active" : undefined} href={tabHref(key)}>{label}<em>{count}</em></Link>
          ))}
        </div>
        {tab === "nodes" ? (
          <section className="dashboard-loop-block">
            <header><strong>运行图</strong><small>{nodes.length} 个节点 · {edgeCount} 条连线</small></header>
            {nodes.length > 0 ? (
              <>
                <LoopDefinitionGraph graph={graph.data} name={definitionName} />
                <ol className="dashboard-loop-node-list">
                  {nodes.map((node, index) => (
                    <li key={node.key} className="dashboard-loop-node" data-tone={node.type === "human_gate" ? "amber" : node.type === "subloop_call" ? "blue" : "neutral"}>
                      <span className="dashboard-loop-node__index">{index + 1}</span>
                      <span className="dashboard-loop-node__body">
                        <strong>{node.label}</strong>
                        <small>{NODE_KIND_LABELS[node.type] ?? node.type} · {node.key}</small>
                      </span>
                      <span className="dashboard-loop-node__model">
                        <strong>{node.type === "agent_action" || node.type === "subloop_call" ? "执行端绑定" : "平台节点"}</strong>
                        <small>{node.type === "agent_action" && typeof Reflect.get(node, "reasoningEffort") === "string" ? `推理强度 ${Reflect.get(node, "reasoningEffort")}` : "在编辑器中配置"}</small>
                      </span>
                    </li>
                  ))}
                </ol>
              </>
            ) : (
              <p className="dashboard-footnote">当前草稿无法解析为可展示的运行图，请在编辑器中修复节点与连线。</p>
            )}
          </section>
        ) : null}
        {tab === "versions" ? (
          <section className="dashboard-loop-block">
            <header><strong>版本记录</strong><small>{versionRows.length} 个版本</small></header>
            {versionRows.length > 0 ? (
              <ol className="dashboard-loop-version-list">
                {versionRows.map((version) => (
                  <li key={version.id} className="dashboard-loop-version" data-current={version.id === activeVersionId ? "true" : undefined}>
                    <span className="dashboard-loop-version__id"><strong>v{version.versionNumber}</strong><small>{version.status ?? "已发布"}</small></span>
                    <span className="dashboard-loop-version__note">{version.checksum ? `校验 ${version.checksum.slice(0, 12)}…` : "未记录校验值"}</span>
                    {version.id === activeVersionId ? <em className="dashboard-loop-version__current">当前</em> : <span className="dashboard-loop-version__spacer" aria-hidden="true" />}
                  </li>
                ))}
              </ol>
            ) : (
              <p className="dashboard-footnote">该定义尚未发布任何版本。</p>
            )}
          </section>
        ) : null}
        {tab === "bindings" ? (
          <section className="dashboard-loop-block">
            <header><strong>项目绑定</strong><small>{facts.bindings.length} 个</small></header>
            {facts.bindings.length > 0 ? (
              <div className="dashboard-loop-bindings">
                {facts.bindings.map((binding) => (
                  <div key={binding.id}>
                    <span><strong>{binding.projectName}</strong><small>{binding.activeVersionNumber ? `运行 v${binding.activeVersionNumber}` : "未指定版本"}</small></span>
                    <span className={`dashboard-status ${binding.status === "enabled" ? "dashboard-status--positive" : "dashboard-status--neutral"}`}>{binding.status === "enabled" ? "已启用" : binding.status}</span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="dashboard-footnote">该 Loop 尚未绑定项目。绑定在项目设置的 Loop 配置中完成，定时启动由项目的定时任务管理。</p>
            )}
          </section>
        ) : null}
      </section>
      </section>
      </div>
    </WorkbenchShell>
  );
}
