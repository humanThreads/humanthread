import { NextResponse } from "next/server";

export async function POST(_request: Request, _context: { params: Promise<{ projectId: string }> }) {
  return NextResponse.json({
    ok: false,
    code: "legacy_worker_path_retired",
    error: "项目 Worker 部署已下线，请在公司管理的执行网关中管理 Worker。",
    repairRoute: "/companies",
  }, { status: 410 });
}
