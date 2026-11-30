"use client";

import {
  ArrowLeft,
  Clock3,
  History,
  PanelRightClose,
  X,
} from "lucide-react";
import type { WorkbenchDocumentRevision } from "../../lib/workbench/workbench-documents";
import { DocumentMarkdownRenderer } from "./document-markdown-renderer";
import { formatWorkbenchDateTime } from "./workbench-sections";

interface DocumentRevisionPanelProps {
  revisions: WorkbenchDocumentRevision[];
  open: boolean;
  mobileOpen: boolean;
  selectedRevisionId: string | null;
  loading?: boolean;
  onOpenChange(open: boolean): void;
  onMobileOpenChange(open: boolean): void;
  onSelectRevision(revisionId: string | null): void;
}

function RevisionPanelBody({
  revisions,
  selectedRevisionId,
  loading = false,
  onCollapse,
  onCloseMobile,
  onSelectRevision,
}: {
  revisions: WorkbenchDocumentRevision[];
  selectedRevisionId: string | null;
  /** True while an on-demand revision body is being fetched. */
  loading?: boolean;
  onCollapse?: () => void;
  onCloseMobile?: () => void;
  onSelectRevision(revisionId: string | null): void;
}) {
  const selectedRevision = revisions.find((revision) => revision.id === selectedRevisionId) ?? null;

  return (
    <>
      <header>
        <div>
          {selectedRevision ? (
            <button
              type="button"
              onClick={() => onSelectRevision(null)}
              aria-label="返回修订列表"
              title="返回修订列表"
              className="dashboard-icon-button"
            >
              <ArrowLeft size={16} />
            </button>
          ) : <History size={16} aria-hidden="true" />}
          <span>
            <strong>{selectedRevision ? `版本 v${selectedRevision.version}` : "修订记录"}</strong>
            <small>{selectedRevision ? "只读历史版本" : `${revisions.length} 个版本`}</small>
          </span>
        </div>
        {onCollapse ? (
          <button
            type="button"
            onClick={onCollapse}
            aria-label="收起修订记录"
            title="收起修订记录"
            className="dashboard-icon-button"
          >
            <PanelRightClose size={16} />
          </button>
        ) : null}
        {onCloseMobile ? (
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label="关闭修订记录"
            title="关闭修订记录"
            className="dashboard-icon-button"
          >
            <X size={17} />
          </button>
        ) : null}
      </header>

      {selectedRevision ? (
        <>
          <div className="dashboard-doc-revisions__meta">
            <div className="flex items-center gap-1.5"><Clock3 size={13} />{formatWorkbenchDateTime(selectedRevision.createdAt)}</div>
            <div className="mt-1">来源：{selectedRevision.source}</div>
          </div>
        <div className="dashboard-doc-revisions__preview">
            {loading
              ? <p className="dashboard-task-empty" role="status">正在加载版本内容…</p>
              : <DocumentMarkdownRenderer markdown={selectedRevision.contentMarkdown} className="dashboard-doc-readonly" />}
          </div>
        </>
      ) : (
        <div className="dashboard-doc-revisions__body">
          {revisions.length > 0 ? (
            <ol className="dashboard-doc-revisions__list">
              {revisions.map((revision) => (
                <li key={revision.id}>
                  <button
                    type="button"
                    onClick={() => onSelectRevision(revision.id)}
                    aria-label={`查看版本 v${revision.version}`}
                  >
                    <strong>v{revision.version}</strong>
                    <small>{revision.source} · {formatWorkbenchDateTime(revision.createdAt)}</small>
                  </button>
                </li>
              ))}
            </ol>
          ) : <p className="dashboard-task-empty">暂无修订记录</p>}
        </div>
      )}
    </>
  );
}

export function DocumentRevisionPanel({
  revisions,
  open,
  mobileOpen,
  selectedRevisionId,
  loading = false,
  onOpenChange,
  onMobileOpenChange,
  onSelectRevision,
}: DocumentRevisionPanelProps) {
  return (
    <>
      {open ? (
        <aside className="dashboard-doc-revisions" aria-label="修订记录侧栏">
          <RevisionPanelBody
            revisions={revisions}
            selectedRevisionId={selectedRevisionId}
            loading={loading}
            onCollapse={() => onOpenChange(false)}
            onSelectRevision={onSelectRevision}
          />
        </aside>
      ) : null}

      {mobileOpen ? (
        <div className="fixed inset-0 z-50 xl:hidden">
          <button
            type="button"
            className="absolute inset-0 bg-[#17233a]/45"
            aria-label="关闭修订记录遮罩"
            onClick={() => onMobileOpenChange(false)}
          />
          <aside className="absolute inset-y-0 right-0 w-[min(94vw,520px)] border-l border-[#ccd5e1] bg-white shadow-xl" aria-label="移动端修订记录">
            <RevisionPanelBody
              revisions={revisions}
              selectedRevisionId={selectedRevisionId}
              loading={loading}
              onCloseMobile={() => onMobileOpenChange(false)}
              onSelectRevision={onSelectRevision}
            />
          </aside>
        </div>
      ) : null}
    </>
  );
}
