"use server";

import type { CompanyWorkerImageCatalogInput } from "./retirement-contract";

export type { CompanyWorkerImageCatalogInput } from "./retirement-contract";

export async function updateCompanyWorkerImageCatalogAction(
  _companyId: string,
  _input: CompanyWorkerImageCatalogInput,
): Promise<{ ok: false; formError: string }> {
  return {
    ok: false,
    formError: "公司 Worker 镜像维护已下线，请由平台管理员在平台设置中维护执行网关镜像目录。",
  };
}
