import { readAuthorizedTuiPageInteraction } from "@/lib/tui-page-interactions/page-interactions";
import { fetchWorkerPageResource } from "@/lib/tui-page-interactions/worker-page-proxy";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const INTERACTION_ID_PATTERN = /^[a-f0-9]{32}$/u;

type Context = { params: Promise<{ interactionId: string; asset: string[] }> };

function notFound(): Response {
  return new Response("not found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "private, no-store, max-age=0" },
  });
}

/**
 * Same authenticated hop as the document itself, so a page can keep its own
 * stylesheets, scripts and images without the member ever learning the Worker's
 * address.
 */
export async function GET(request: Request, context: Context): Promise<Response> {
  const { interactionId, asset } = await context.params;
  if (
    !INTERACTION_ID_PATTERN.test(interactionId)
    || asset.length === 0
    || asset.some((segment) => !segment || segment === "." || segment === ".." || segment.includes("\\") || /[\u0000-\u001F\u007F]/u.test(segment))
  ) {
    return notFound();
  }
  let actor: { userId: string };
  try {
    actor = await resolveWorkbenchApiActor(request);
  } catch {
    return notFound();
  }
  const interaction = await readAuthorizedTuiPageInteraction({ interactionId, userId: actor.userId });
  if (!interaction || !interaction.liveSessionId) return notFound();
  try {
    const resource = await fetchWorkerPageResource({
      interactionId,
      liveSessionId: interaction.liveSessionId,
      path: `/${asset.join("/")}`,
      entryPath: interaction.entryPath,
      accept: request.headers.get("accept") ?? "*/*",
    });
    if (resource.status !== 200) {
      return new Response(null, {
        status: resource.status === 404 ? 404 : 502,
        headers: { "cache-control": "private, no-store, max-age=0" },
      });
    }
    return new Response(new Uint8Array(resource.body), {
      status: 200,
      headers: {
        "content-type": resource.contentType ?? "application/octet-stream",
        "cache-control": "private, no-store, max-age=0",
        vary: "Cookie",
        "x-content-type-options": "nosniff",
      },
    });
  } catch {
    return new Response(null, {
      status: 503,
      headers: { "cache-control": "private, no-store, max-age=0", "retry-after": "3" },
    });
  }
}
