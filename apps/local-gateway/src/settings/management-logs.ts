import type { LogsConsoleQuery, ManagementLogsView } from "../logs/console-view";

/**
 * 控制台日志中心的数据投影：把页面查询参数转换成日志库查询，并在 HTTP 层
 * 补上日志库本身不承担的「按项目过滤」。日志正文仍由日志库按 offset 读取，
 * 此处不缓存正文、不写索引、不上报平台。
 */
export interface ManagementLogsSource {
  loadView(query?: LogsConsoleQuery): Promise<ManagementLogsView>;
}

export interface ManagementLogsRequest {
  project: string | null;
  query: LogsConsoleQuery;
}

export function readLogsConsoleQuery(url: URL): ManagementLogsRequest {
  const text = (name: string): string | null => {
    const value = url.searchParams.get(name)?.trim();
    return value ? value : null;
  };
  const query: LogsConsoleQuery = {};
  const task = text("task");
  const attempt = text("attempt");
  const level = text("level");
  const keyword = text("keyword");
  const from = text("from") ?? text("since");
  const to = text("to") ?? text("until");
  const offset = text("offset");
  const limit = text("limit");
  if (task) query.task = task;
  if (attempt) query.attempt = attempt;
  if (level) query.level = level;
  if (keyword) query.keyword = keyword;
  if (from) query.from = from;
  if (to) query.to = to;
  if (offset) query.offset = offset;
  if (limit) query.limit = limit;
  return { project: text("project"), query };
}

export function acceptsLogsJson(
  acceptHeader: string | null | undefined,
  format: string | null | undefined,
): boolean {
  if (format?.trim().toLowerCase() === "json") return true;
  if (typeof acceptHeader !== "string") return false;
  const lowered = acceptHeader.toLowerCase();
  return lowered.includes("application/json") && !lowered.includes("text/html");
}

export async function loadManagementLogsView(input: {
  logs: ManagementLogsSource;
  url: URL;
  now?: () => Date;
}): Promise<ManagementLogsView> {
  const request = readLogsConsoleQuery(input.url);
  const view = await input.logs.loadView(request.query);
  if (!request.project) return view;
  if (view.state === "unavailable" || view.state === "error" || view.state === "empty") return view;

  const requestedTask = request.query.task?.trim() || null;
  const matched = view.tasks.filter((task) => task.project === request.project);
  if (matched.length === 0) {
    return notFoundProject(view, request.project);
  }
  if (requestedTask && !matched.some((task) => task.taskShortId === requestedTask)) {
    return {
      ...notFoundProject(view, request.project),
      errorCode: "gateway_logs_task_not_found",
    };
  }
  // 默认选中第一个任务时，日志库可能已经读了别的项目的 Attempt；项目过滤必须
  // 重新按项目内任务读取，否则页面会把其它项目的日志行当成当前项目。
  if (!requestedTask) {
    const reloaded = await input.logs.loadView({
      ...request.query,
      task: matched[0]!.taskShortId,
    });
    return {
      ...reloaded,
      tasks: reloaded.tasks.filter((task) => task.project === request.project),
    };
  }
  return { ...view, tasks: matched };
}

function notFoundProject(view: ManagementLogsView, project: string): ManagementLogsView {
  return {
    ...view,
    state: "not_found",
    errorCode: "gateway_logs_project_not_found",
    tasks: [],
    attempts: [],
    lines: [],
    selected: { project, taskShortId: null, attempt: null },
    offset: 0,
    nextOffset: 0,
    eof: true,
    context: null,
  };
}
