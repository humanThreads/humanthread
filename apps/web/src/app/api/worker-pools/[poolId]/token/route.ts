export async function POST(_request: Request, _context: { params: Promise<{ poolId: string }> }): Promise<Response> {
  return Response.json({
    ok: false,
    code: "legacy_worker_path_retired",
    error: "Worker 启动凭证已下线，请在公司管理的执行网关中重新接入 Worker。",
    repairRoute: "/companies",
  }, { status: 410 });
}
