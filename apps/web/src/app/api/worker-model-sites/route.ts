export async function GET(request: Request): Promise<Response> {
  void request;
  return retiredResponse();
}

export async function POST(request: Request): Promise<Response> {
  void request;
  return retiredResponse();
}

function retiredResponse(): Response {
  return Response.json({
    ok: false,
    code: "legacy_worker_path_retired",
    message: "模型站点已迁移到本地执行网关管理。",
  }, { status: 410 });
}
