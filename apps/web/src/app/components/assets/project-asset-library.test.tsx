// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";

import type { AssetLibraryView } from "../../../lib/assets/contracts";
import { ProjectAssetLibrary } from "./project-asset-library";

afterEach(cleanup);

const PASSED = {
  id: "v".repeat(32), version: "1.0.0", checksum: `sha256:${"a".repeat(64)}`,
  mimeType: "text/plain", byteSize: 2048, scanStatus: "passed" as const, createdAt: "2026-11-07T00:00:00.000Z",
};

function view(overrides: Partial<AssetLibraryView> = {}): AssetLibraryView {
  return { backend: "connected", assets: [], demos: [], ...overrides };
}

describe("ProjectAssetLibrary", () => {
  it("shows empty state and backend-pending banner without faking assets", () => {
    render(<ProjectAssetLibrary view={view({ backend: "pending" })} />);
    expect(screen.getByRole("status").textContent).toContain("资产后端尚未接入");
    expect(screen.getByText("还没有资产")).toBeTruthy();
  });

  it("shows upload form only when a project id is provided", () => {
    const { rerender } = render(<ProjectAssetLibrary view={view()} />);
    expect(screen.queryByRole("button", { name: "上传资产" })).toBeNull();
    rerender(<ProjectAssetLibrary view={view()} projectId="project-a" />);
    expect(screen.getByRole("button", { name: "上传资产" })).toBeTruthy();
  });

  it("lists assets and keeps scan-failed versions unavailable", async () => {
    render(<ProjectAssetLibrary view={view({
      assets: [{
        id: "a".repeat(32), name: "需求说明", kind: "text", tags: ["需求"],
        storageStatus: "online", referenceCount: 2,
        versions: [PASSED, { ...PASSED, id: "w".repeat(32), version: "1.1.0", scanStatus: "failed" }],
      }],
    })} />);
    expect(screen.getByText("需求说明")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: /需求说明/u }));
    expect(screen.getByText("扫描失败")).toBeTruthy();
    expect(screen.getAllByText("不可下载").length).toBeGreaterThan(0);
  });

  it("marks offline storage as non-downloadable", async () => {
    render(<ProjectAssetLibrary view={view({
      assets: [{
        id: "b".repeat(32), name: "封面图", kind: "image", tags: [], storageStatus: "offline", referenceCount: 0, versions: [PASSED],
      }],
    })} />);
    expect(screen.getByText(/存储离线/u)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: /封面图/u }));
    expect(screen.getByText("不可下载")).toBeTruthy();
  });

  it("shows worker checksum mismatch and blocks preview when preview URL is missing", () => {
    render(<ProjectAssetLibrary view={view({
      demos: [{
        id: "d".repeat(32), name: "结算原型",
        versions: [{
          id: "e".repeat(32), version: "3", entryPath: "index.html", checksum: `sha256:${"f".repeat(64)}`,
          previewUrl: null,
          workerCheck: { expectedVersion: "3", actualVersion: "2", checksumMatch: false, status: "mismatch", evidence: ["worker:check"] },
        }],
      }],
    })} />);
    expect(screen.getByText(/Worker 版本不一致/u)).toBeTruthy();
    expect(screen.getByText("预览未接入")).toBeTruthy();
  });
});
