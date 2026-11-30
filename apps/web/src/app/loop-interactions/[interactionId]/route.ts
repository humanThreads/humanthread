import { renderWorkerPageNotice, withWorkerPageBootstrap } from "@/lib/tui-page-interactions/page-bootstrap";
import { readAuthorizedTuiPageInteraction } from "@/lib/tui-page-interactions/page-interactions";
import { fetchWorkerPageResource } from "@/lib/tui-page-interactions/worker-page-proxy";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const INTERACTION_ID_PATTERN = /^[a-f0-9]{32}$/u;
const NO_STORE = "private, no-store, max-age=0";

type Context = { params: Promise<{ interactionId: string }> };

function html(body: string, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": NO_STORE,
      vary: "Cookie",
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      ...extraHeaders,
    },
  });
}

/**
 * Serves the Worker's page as the document itself. The platform keeps it on the
 * session cookie instead of exposing the Worker address, but it no longer owns
 * a shell: what the member sees and drives is the Worker's own HTML.
 */
export async function GET(request: Request, context: Context): Promise<Response> {
  const { interactionId } = await context.params;
  const publicPath = `/loop-interactions/${interactionId}`;
  if (!INTERACTION_ID_PATTERN.test(interactionId)) {
    return html(renderWorkerPageNotice({ title: "页面不存在", message: "这个页面链接无效。" }), 404);
  }
  let actor: { userId: string };
  try {
    actor = await resolveWorkbenchApiActor(request);
  } catch {
    return Response.redirect(new URL(`/login?next=${encodeURIComponent(publicPath)}`, request.url), 307);
  }
  const interaction = await readAuthorizedTuiPageInteraction({ interactionId, userId: actor.userId });
  if (!interaction) {
    return html(renderWorkerPageNotice({ title: "页面不存在", message: "这个页面不存在，或你不在该项目的成员名单里。" }), 404);
  }
  if (interaction.status === "expired") {
    return html(renderWorkerPageNotice({
      title: "执行已失效",
      message: "执行它的 Worker 进程已经结束，平台正在重新执行这一步；稍后回到任务里可以拿到新链接。",
      detail: interactionId,
    }));
  }
  if (interaction.status === "submitted") {
    return html(renderWorkerPageNotice({
      title: "已提交",
      message: "你的回答已经收到，执行继续中。",
      detail: interactionId,
    }));
  }
  if (!interaction.liveSessionId) {
    return html(renderWorkerPageNotice({
      title: "页面暂时不可用",
      message: "这次执行还没有和平台建立通道，请稍后刷新。",
      detail: interactionId,
    }), 503, { "retry-after": "5", });
  }
  try {
    const resource = await fetchWorkerPageResource({
      interactionId,
      liveSessionId: interaction.liveSessionId,
      path: `/${interaction.entryPath.replace(/^\/+/u, "")}`,
      entryPath: interaction.entryPath,
    });
    if (resource.status !== 200) {
      return html(renderWorkerPageNotice({
        title: "页面暂时不可用",
        message: resource.status === 404
          ? "执行 Worker 上没有这个页面。请从任务里重新打开最新的页面链接，或等待本次执行重跑。"
          : "执行 Worker 返回了错误，请稍后重试。",
        detail: `worker_page_${resource.status}`,
      }), 502);
    }
    return html(withWorkerPageBootstrap(resource.body.toString("utf8"), { interactionId, publicPath, submissionPending: interaction.submissionPending === true, ...(interaction.reviewCommandId === undefined ? {} : {reviewCommandId: interaction.reviewCommandId}) }));
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "worker_page_unavailable";
    if (code === "worker_page_offline" || code === "worker_page_gateway_unavailable" || code === "worker_page_timeout") {
      // 刷新即重试：页面自己会回来，用户不需要理解 Relay 或 Worker 重启。
      return html(renderWorkerPageNotice({
        title: "执行节点暂时离线",
        message: "承载这个页面的执行节点正在恢复，页面会自动重试。",
        refreshSeconds: 3,
        detail: code,
      }), 503, { "retry-after": "3" });
    }
    return html(renderWorkerPageNotice({
      title: "页面暂时不可用",
      message: "平台无法取回这个页面，请稍后重试。",
      refreshSeconds: 5,
      detail: code,
    }), 502, { "retry-after": "5" });
  }
}
