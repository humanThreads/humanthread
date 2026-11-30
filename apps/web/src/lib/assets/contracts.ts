/** 项目资产库前端契约 v1；后端 HT100109/HT100108 接入前只用于 UI 与测试。 */
export const ASSET_KINDS = ["text", "image", "video", "node", "demo"] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];

export type AssetScanStatus = "pending" | "passed" | "failed";
export type AssetStorageStatus = "online" | "offline";

export interface AssetVersionView {
  id: string;
  version: string;
  checksum: string;
  mimeType: string;
  byteSize: number;
  scanStatus: AssetScanStatus;
  createdAt: string;
}

export interface ProjectAssetView {
  id: string;
  name: string;
  kind: AssetKind;
  tags: string[];
  storageStatus: AssetStorageStatus;
  referenceCount: number;
  versions: AssetVersionView[];
}

export interface WorkerCheckView {
  expectedVersion: string;
  actualVersion: string;
  checksumMatch: boolean;
  status: "passed" | "mismatch" | "missing";
  evidence: string[];
}

export interface DemoVersionView {
  id: string;
  version: string;
  entryPath: string;
  checksum: string;
  previewUrl: string | null;
  workerCheck: WorkerCheckView | null;
}

export interface DemoAssetView {
  id: string;
  name: string;
  versions: DemoVersionView[];
}

export interface AssetStorageAdapterView {
  kind: string;
  label: string;
  status: "ready" | "unsupported" | "pending_verification";
  canRead: boolean;
  canWrite: boolean;
  reason: string;
}

export interface AssetLibraryView {
  backend: "connected" | "pending";
  assets: ProjectAssetView[];
  demos: DemoAssetView[];
  storage?: AssetStorageAdapterView[];
}

export const ASSET_KIND_LABEL: Record<AssetKind, string> = {
  text: "文本",
  image: "图片",
  video: "视频",
  node: "节点",
  demo: "Demo",
};

export const SCAN_LABEL: Record<AssetScanStatus, string> = {
  pending: "扫描中",
  passed: "扫描通过",
  failed: "扫描失败",
};

export function isRunnableVersion(version: AssetVersionView | undefined): boolean {
  return Boolean(version && version.scanStatus === "passed");
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value >= 10 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`;
}
