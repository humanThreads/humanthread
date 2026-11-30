import { describe, expect, it, vi } from "vitest";

vi.mock("@humanthread/db", () => ({
  createWorkerImageSource: vi.fn(),
  createWorkerImageVersion: vi.fn(),
  setWorkerImageVersionStatus: vi.fn(),
}));

import { updateCompanyWorkerImageCatalogAction } from "./actions";

describe("公司 Worker 镜像目录动作", () => {
  it("returns a retirement error without touching database image operations", async () => {
    const { createWorkerImageSource, createWorkerImageVersion, setWorkerImageVersionStatus } = await import("@humanthread/db");

    await expect(updateCompanyWorkerImageCatalogAction("company_1", {
      kind: "source",
      name: "公司专属 Worker",
      repository: "registry.example.com/company-worker",
    })).resolves.toEqual({
      ok: false,
      formError: "公司 Worker 镜像维护已下线，请由平台管理员在平台设置中维护执行网关镜像目录。",
    });

    expect(createWorkerImageSource).not.toHaveBeenCalled();
    expect(createWorkerImageVersion).not.toHaveBeenCalled();
    expect(setWorkerImageVersionStatus).not.toHaveBeenCalled();
  });
});
