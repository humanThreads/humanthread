export async function PATCH(request: Request, context: { params: Promise<{ siteId: string }> }): Promise<Response> {
  void request;
  await context.params;
  return retiredResponse();
}

export async function DELETE(request: Request, context: { params: Promise<{ siteId: string }> }): Promise<Response> {
  void request;
  await context.params;
  return retiredResponse();
}

function retiredResponse(): Response {
  return Response.json({
    ok: false,
    code: "legacy_worker_path_retired",
    message: "模型站点已迁移到本地执行网关管理。",
  }, { status: 410 });
}
