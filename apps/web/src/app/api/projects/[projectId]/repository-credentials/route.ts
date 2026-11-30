export async function POST(): Promise<Response> {
  return Response.json({
    ok: false,
    code: "legacy_worker_path_retired",
    error: "项目仓库凭证已迁移到本地执行网关管理，平台不再接收 Git 用户名或 Token。",
  }, { status: 410 });
}
