"use client";

import type {
  ReleaseArtifactId,
  ReleaseManifestEntry,
} from "@humanthread/shared";
import {
  Check,
  Copy,
  Download,
  HardDriveDownload,
  RefreshCw,
  Smartphone,
  Terminal,
} from "lucide-react";
import Link from "next/link";
import { useState, type ComponentType, type ReactNode } from "react";

import type { ReleaseCatalog } from "../../lib/downloads/release-catalog";
import { getWorkbenchButtonClassName } from "../components/workbench-ui";

interface DownloadCatalogProps {
  catalog: ReleaseCatalog;
  error?: boolean;
}

interface DownloadSlot {
  id: ReleaseArtifactId;
  label: string;
  architecture: string;
  href: string;
}

interface DownloadCategory {
  id: string;
  anchor: string;
  title: string;
  description: string;
  icon: ComponentType<{ "aria-hidden"?: boolean; size?: number }>;
  slots: DownloadSlot[];
}

const DESKTOP_GROUPS: Array<{ platform: string; description: string; slots: DownloadSlot[] }> = [
  {
    platform: "macOS",
    description: "Apple Silicon（M 系列）",
    slots: [
      { id: "desktop.macos.arm64", label: "Apple Silicon", architecture: "arm64", href: "/downloads/artifacts/desktop/macos/arm64" },
    ],
  },
  {
    platform: "Windows",
    description: "64 位安装包",
    slots: [
      { id: "desktop.windows.x64", label: "Windows x64", architecture: "x64", href: "/downloads/artifacts/desktop/windows/x64" },
    ],
  },
  {
    platform: "Linux",
    description: "64 位 AppImage",
    slots: [
      { id: "desktop.linux.x64", label: "Linux x64", architecture: "x64", href: "/downloads/artifacts/desktop/linux/x64" },
    ],
  },
];

const MOBILE_SLOTS: DownloadSlot[] = [
  { id: "mobile.android.universal", label: "Android APK", architecture: "通用安装包", href: "/downloads/artifacts/mobile/android" },
];

const CLI_SLOTS: DownloadSlot[] = [
  { id: "cli.node", label: "Agent CLI", architecture: "Node.js 22+", href: "/downloads/artifacts/cli" },
];

// Categories are the page's information architecture: one anchor per family of
// artifacts, so the overview can jump straight to the right download.
const CATEGORIES: DownloadCategory[] = [
  {
    id: "desktop",
    anchor: "downloads-desktop",
    title: "桌面客户端",
    description: "macOS、Windows、Linux",
    icon: HardDriveDownload,
    slots: DESKTOP_GROUPS.flatMap((group) => group.slots),
  },
  {
    id: "mobile",
    anchor: "downloads-mobile",
    title: "移动端",
    description: "Android",
    icon: Smartphone,
    slots: MOBILE_SLOTS,
  },
  {
    id: "cli",
    anchor: "downloads-cli",
    title: "命令行与执行端",
    description: "ht 命令行与 Worker",
    icon: Terminal,
    slots: CLI_SLOTS,
  },
];

function formatBytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(value));
}

function publishedCount(slots: DownloadSlot[], catalog: ReleaseCatalog): number {
  return slots.filter((slot) => catalog.artifacts[slot.id]).length;
}

function ArtifactRow({
  slot,
  entry,
  icon: Icon,
}: {
  slot: DownloadSlot;
  entry: ReleaseManifestEntry | undefined;
  icon: ComponentType<{ "aria-hidden"?: boolean; size?: number }>;
}) {
  const [copied, setCopied] = useState(false);

  async function copySha256() {
    if (!entry) return;
    await navigator.clipboard.writeText(entry.sha256);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }

  return (
    <div className="has-icon" data-download-artifact={slot.id}>
      <Icon aria-hidden={true} size={15} />
      <span>
        <strong>{slot.label}</strong>
        <small>
          {entry
            ? `${slot.architecture} · 版本 ${entry.version} · ${formatBytes(entry.size)} · ${formatDate(entry.publishedAt)}`
            : slot.architecture}
        </small>
        {entry ? (
          <small className="dashboard-download-sha" title={entry.sha256}>
            SHA256 {entry.sha256.slice(0, 16)}…
          </small>
        ) : null}
      </span>
      <span className="dashboard-download-row__actions">
        {entry ? (
          <>
            <button
              type="button"
              onClick={copySha256}
              title={copied ? `已复制 ${slot.label} SHA256` : `复制 ${slot.label} SHA256`}
              aria-label={copied ? `已复制 ${slot.label} SHA256` : `复制 ${slot.label} SHA256`}
              className="dashboard-icon-button"
            >
              {copied ? <Check aria-hidden="true" size={14} /> : <Copy aria-hidden="true" size={14} />}
            </button>
            <Link
              href={slot.href}
              aria-label={`下载 ${slot.label}`}
              className={getWorkbenchButtonClassName({ variant: "primary", size: "small" })}
            >
              <Download aria-hidden="true" size={14} />
              下载
            </Link>
          </>
        ) : (
          <span className="dashboard-status dashboard-status--neutral">尚未发布</span>
        )}
      </span>
    </div>
  );
}

function CategorySection({
  category,
  catalog,
  children,
}: {
  category: DownloadCategory;
  catalog: ReleaseCatalog;
  children: ReactNode;
}) {
  const published = publishedCount(category.slots, catalog);
  const total = category.slots.length;
  const Icon = category.icon;

  return (
    <section
      id={category.anchor}
      className="dashboard-detail-section"
      aria-labelledby={`${category.anchor}-title`}
    >
      <header>
        <span className="dashboard-download-section-title">
          <span className="dashboard-download-section-title__icon" aria-hidden="true">
            <Icon aria-hidden={true} size={14} />
          </span>
          <strong id={`${category.anchor}-title`}>{category.title}</strong>
        </span>
        <small>{published}/{total} 已发布</small>
      </header>
      {children}
    </section>
  );
}

export function DownloadCatalog({ catalog, error = false }: DownloadCatalogProps) {
  const [activeDesktopPlatform, setActiveDesktopPlatform] = useState(DESKTOP_GROUPS[0]!.platform);

  if (error) {
    return (
      <section className="dashboard-detail-section" aria-labelledby="downloads-error-title">
        <header>
          <strong id="downloads-error-title">当前无法读取发行信息</strong>
          <small>下载服务未返回有效目录。</small>
        </header>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className={getWorkbenchButtonClassName({ variant: "secondary", size: "normal", className: "w-fit" })}
        >
          <RefreshCw aria-hidden="true" size={15} />
          重试
        </button>
      </section>
    );
  }

  const activeDesktopGroup = DESKTOP_GROUPS.find(
    (group) => group.platform === activeDesktopPlatform,
  ) ?? DESKTOP_GROUPS[0]!;
  const totalSlots = CATEGORIES.reduce((sum, category) => sum + category.slots.length, 0);
  const totalPublished = CATEGORIES.reduce(
    (sum, category) => sum + publishedCount(category.slots, catalog),
    0,
  );

  function selectDesktopPlatform(index: number) {
    const group = DESKTOP_GROUPS[index];
    if (!group) return;
    setActiveDesktopPlatform(group.platform);
    document.getElementById(`downloads-desktop-tab-${group.platform.toLowerCase()}`)?.focus();
  }

  function handleDesktopTabKeyDown(event: React.KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % DESKTOP_GROUPS.length;
    if (event.key === "ArrowLeft") nextIndex = (index - 1 + DESKTOP_GROUPS.length) % DESKTOP_GROUPS.length;
    if (event.key === "Home") nextIndex = 0;
    if (event.key === "End") nextIndex = DESKTOP_GROUPS.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    selectDesktopPlatform(nextIndex);
  }

  return (
    <div className="dashboard-view-panel" data-downloads-workspace>
      <section className="dashboard-detail-section" aria-labelledby="downloads-overview-title">
        <header>
          <strong id="downloads-overview-title">下载分类</strong>
          <small>
            {totalPublished}/{totalSlots} 个安装包已发布
            {catalog.publishedAt ? ` · 目录更新 ${formatDate(catalog.publishedAt)}` : ""}
          </small>
        </header>
        <nav className="dashboard-download-nav" aria-label="下载分类">
          {CATEGORIES.map((category) => {
            const Icon = category.icon;
            return (
              <a
                key={category.id}
                href={`#${category.anchor}`}
                className="dashboard-download-nav__item"
              >
                <span className="dashboard-download-nav__icon">
                  <Icon aria-hidden={true} size={15} />
                </span>
                <span className="dashboard-download-nav__copy">
                  <strong>{category.title}</strong>
                  <small>{category.description}</small>
                </span>
                <em>{publishedCount(category.slots, catalog)}/{category.slots.length}</em>
              </a>
            );
          })}
        </nav>
        <p className="dashboard-footnote">未发布的平台只显示状态，不生成下载链接。</p>
      </section>

      <CategorySection category={CATEGORIES[0]!} catalog={catalog}>
        <nav className="dashboard-tabs" aria-label="桌面客户端平台">
          {DESKTOP_GROUPS.map((group, index) => {
            const selected = group.platform === activeDesktopGroup.platform;
            return (
              <button
                key={group.platform}
                id={`downloads-desktop-tab-${group.platform.toLowerCase()}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={`downloads-desktop-panel-${group.platform.toLowerCase()}`}
                tabIndex={selected ? 0 : -1}
                onClick={() => setActiveDesktopPlatform(group.platform)}
                onKeyDown={(event) => handleDesktopTabKeyDown(event, index)}
              >
                {group.platform}
              </button>
            );
          })}
        </nav>
        <div
          id={`downloads-desktop-panel-${activeDesktopGroup.platform.toLowerCase()}`}
          role="tabpanel"
          aria-labelledby={`downloads-desktop-tab-${activeDesktopGroup.platform.toLowerCase()}`}
        >
          <p className="dashboard-footnote">{activeDesktopGroup.description}</p>
          <div className="dashboard-detail-list">
            {activeDesktopGroup.slots.map((slot) => (
              <ArtifactRow
                key={slot.id}
                slot={slot}
                entry={catalog.artifacts[slot.id]}
                icon={HardDriveDownload}
              />
            ))}
          </div>
        </div>
      </CategorySection>

      <CategorySection category={CATEGORIES[1]!} catalog={catalog}>
        <div className="dashboard-detail-list">
          {MOBILE_SLOTS.map((slot) => (
            <ArtifactRow
              key={slot.id}
              slot={slot}
              entry={catalog.artifacts[slot.id]}
              icon={Smartphone}
            />
          ))}
        </div>
      </CategorySection>

      <CategorySection category={CATEGORIES[2]!} catalog={catalog}>
        <div className="dashboard-detail-list">
          {CLI_SLOTS.map((slot) => (
            <ArtifactRow
              key={slot.id}
              slot={slot}
              entry={catalog.artifacts[slot.id]}
              icon={Terminal}
            />
          ))}
        </div>
        <div className="dashboard-detail-list">
          <div className="has-icon">
            <Terminal aria-hidden={true} size={15} />
            <span>
              <strong>Unix Shell</strong>
              <small>
                <code>npm install -g ./humanthread-cli.tgz</code>
              </small>
            </span>
          </div>
          <div className="has-icon">
            <Terminal aria-hidden={true} size={15} />
            <span>
              <strong>Windows</strong>
              <small>
                <code>npm install -g .\humanthread-cli.tgz</code>
              </small>
            </span>
          </div>
        </div>
        <p className="dashboard-footnote">
          安装完成后运行 <code>ht --help</code> 验证。
        </p>
      </CategorySection>
    </div>
  );
}
