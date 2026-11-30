"use client";

import { markdown } from "@codemirror/lang-markdown";
import { animate } from "animejs";
import { Check, ChevronRight, Eye, FileUp, Pencil, Save } from "lucide-react";
import dynamic from "next/dynamic";
import { useRef, useState, useTransition, type ReactNode } from "react";
import { DocumentMarkdownRenderer } from "./document-markdown-renderer";
import { DocumentHtmlPreview } from "./document-html-preview";
import {
  readDocumentWorkspaceSnapshot,
  shouldRestoreCurrentDocumentWorkspace,
  writeDocumentWorkspaceSnapshot,
  type DocumentWorkspaceSnapshotStorage,
} from "./document-workspace-state";

const CodeMirror = dynamic(() => import("@uiw/react-codemirror"), {
  ssr: false,
  loading: () => <div className="h-full min-h-0 bg-[#f2f5fa]" aria-label="Markdown 编辑器加载中" />,
});

export const DOCUMENT_SAVE_CONFLICT_MESSAGE = "文档已被更新，请刷新后合并。";
export const DOCUMENT_EDITOR_MODES = ["edit", "view"] as const;
type DocumentEditorMode = (typeof DOCUMENT_EDITOR_MODES)[number];

export interface MarkdownDocumentEditorDocument {
  id: string;
  projectId?: string | null;
  title: string;
  path: string;
  contentMarkdown: string;
  version: number;
  format?: "markdown" | "htm";
}

interface MarkdownDocumentEditorProps {
  document: MarkdownDocumentEditorDocument;
  canWrite?: boolean;
  workspaceActions?: ReactNode;
  workspaceScopeKey?: string;
}

interface UpdateDocumentResponse {
  ok: boolean;
  document?: { id: string; version: number };
  error?: string;
}

interface AttachmentUploadResponse {
  ok: boolean;
  attachment?: {
    originalName: string;
    mimeType: string;
    markdownUrl: string;
  };
  error?: string;
}

export function buildAttachmentMarkdown(attachment: {
  originalName: string;
  mimeType: string;
  markdownUrl: string;
}) {
  return attachment.mimeType.startsWith("image/")
    ? `![${attachment.originalName}](${attachment.markdownUrl})`
    : `[${attachment.originalName}](${attachment.markdownUrl})`;
}

export function shouldAttachDiagramPreview(attachment: { originalName: string; mimeType: string }) {
  return attachment.mimeType === "application/vnd.xmind.workbook"
    || attachment.mimeType === "application/vnd.ms-visio.drawing"
    || /\.(?:xmind|vsdx|vsd)$/iu.test(attachment.originalName);
}

export function getInitialDocumentEditorMode(): DocumentEditorMode {
  return "view";
}

export function getRestoredDocumentEditorMode(
  scopeKey: string,
  storage: DocumentWorkspaceSnapshotStorage,
  shouldRestore: boolean,
): DocumentEditorMode {
  const mode = readDocumentWorkspaceSnapshot(scopeKey, storage, shouldRestore)?.mode;
  return mode === "edit" || mode === "view"
    ? mode
    : getInitialDocumentEditorMode();
}

export function MarkdownDocumentEditor({
  document,
  canWrite = true,
  workspaceActions,
  workspaceScopeKey = document.id,
}: MarkdownDocumentEditorProps) {
  const [title, setTitle] = useState(document.title);
  const [contentMarkdown, setContentMarkdown] = useState(document.contentMarkdown);
  const isHtmlDocument = document.format === "htm" || document.path.toLowerCase().endsWith(".htm");
  const [version, setVersion] = useState(document.version);
  const [mode, setMode] = useState<DocumentEditorMode>(() => {
    if (typeof window === "undefined") return getInitialDocumentEditorMode();
    return getRestoredDocumentEditorMode(
      workspaceScopeKey,
      window.sessionStorage,
      shouldRestoreCurrentDocumentWorkspace(),
    );
  });
  const [message, setMessage] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const messageRef = useRef<HTMLDivElement>(null);
  const parentPath = document.path.split("/").filter(Boolean).slice(0, -1).join(" / ") || "空间文档";
  function selectMode(nextMode: DocumentEditorMode) {
    setMode(nextMode);
    writeDocumentWorkspaceSnapshot(workspaceScopeKey, { mode: nextMode });
  }

  function showMessage(value: string) {
    setMessage(value);
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    requestAnimationFrame(() => {
      if (messageRef.current) {
        animate(messageRef.current, { opacity: [0, 1], translateY: [4, 0], duration: 220 });
      }
    });
  }

  async function saveDocument() {
    setMessage(null);
    const response = await fetch(`/api/documents/${encodeURIComponent(document.id)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedVersion: version, title, contentMarkdown }),
    });
    const body = (await response.json()) as UpdateDocumentResponse;
    if (!response.ok || !body.ok || !body.document) {
      showMessage(response.status === 409 ? DOCUMENT_SAVE_CONFLICT_MESSAGE : (body.error ?? "文档保存失败"));
      return;
    }
    setVersion(body.document.version);
    selectMode("view");
    showMessage(`已保存为 v${body.document.version}`);
  }

  async function uploadAttachment(file: File) {
    const formData = new FormData();
    formData.set("file", file);
    const response = await fetch(
      `/api/documents/${encodeURIComponent(document.id)}/attachments`,
      { method: "POST", body: formData },
    );
    const body = (await response.json()) as AttachmentUploadResponse;
    if (!response.ok || !body.ok || !body.attachment) {
      showMessage(body.error ?? "附件上传失败");
      return;
    }
    const markdownValue = buildAttachmentMarkdown(body.attachment);
    setContentMarkdown((current) => `${current}${current.endsWith("\n") || !current ? "" : "\n\n"}${markdownValue}\n`);
    if (shouldAttachDiagramPreview(body.attachment)) selectMode("edit");
    showMessage(`已插入 ${body.attachment.originalName}`);
  }

  return (
    <section className="dashboard-doc-content-editor">
      <header className="dashboard-doc-main__head">
        <div className="dashboard-doc-breadcrumb">
          <span title={parentPath}>{parentPath}</span>
          <ChevronRight aria-hidden="true" />
          <input
            value={title}
            disabled={!canWrite || mode !== "edit"}
            onChange={(event) => setTitle(event.target.value)}
            aria-label="文档标题"
          />
          <em>v{version}</em>
        </div>
        <div className="dashboard-doc-actions">
          {workspaceActions}
          {canWrite ? (
            <>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif,text/html,application/pdf,text/plain,text/csv,text/markdown,application/json,application/zip,application/vnd.xmind.workbook,application/vnd.ms-visio.drawing,.xmind,.vsdx,.vsd,.docx,.xlsx,.pptx"
              className="hidden"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                if (file) void uploadAttachment(file);
                event.currentTarget.value = "";
              }}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              title="上传图片或附件"
              aria-label="上传图片或附件"
              className="dashboard-icon-button"
            >
              <FileUp size={16} />
            </button>
            <button
              type="button"
              aria-pressed={mode === "edit"}
              onClick={() => selectMode(mode === "edit" ? "view" : "edit")}
              className="dashboard-secondary-button"
            >
              {mode === "edit" ? <Eye size={14} /> : <Pencil size={14} />}
              {mode === "edit" ? "查看" : "编辑"}
            </button>
            {mode === "edit" ? (
              <button
                type="button"
                disabled={isPending}
                onClick={() => startTransition(() => void saveDocument())}
                className="dashboard-primary-button"
              >
                <Save size={14} />
                {isPending ? "保存中" : "保存"}
              </button>
            ) : null}
            </>
          ) : null}
        </div>
      </header>

      {message ? (
        <div ref={messageRef} role={message.startsWith("已保存") || message.startsWith("已插入") ? "status" : "alert"} className="dashboard-doc-banner">
          <span className="inline-flex items-center gap-1.5"><Check size={13} />{message}</span>
        </div>
      ) : null}

      <div className="dashboard-doc-content-body">
        {mode === "edit" ? (
          <div className="dashboard-doc-content dashboard-doc-content--edit">
            <CodeMirror
              value={contentMarkdown}
              height="100%"
              extensions={[markdown()]}
              onChange={setContentMarkdown}
              basicSetup={{ lineNumbers: true, foldGutter: true }}
              theme="light"
              className="h-full text-sm"
            />
          </div>
        ) : null}
        {mode === "view" ? (
          <div className="dashboard-doc-content">
            {isHtmlDocument ? (
              <div className="dashboard-doc-readonly"><DocumentHtmlPreview title={title} html={contentMarkdown} /></div>
            ) : <DocumentMarkdownRenderer markdown={contentMarkdown} className="dashboard-doc-readonly" />}
          </div>
        ) : null}
      </div>
    </section>
  );
}
