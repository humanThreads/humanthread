"use client";

import { History, Menu, PanelLeftOpen, PanelRightOpen, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { WorkbenchDocumentRevision } from "../../lib/workbench/workbench-documents";
import { DocumentTree } from "./document-tree";
import { DocumentProjectSwitcher } from "./document-project-switcher";
import { DocumentRevisionPanel } from "./document-revision-panel";
import { MarkdownDocumentEditor, type MarkdownDocumentEditorDocument } from "./markdown-document-editor";
import {
  clearDocumentWorkspaceSnapshot,
  clearDocumentWorkspaceSnapshots,
  hasPendingDocumentWorkspaceNavigation,
  shouldRestoreCurrentDocumentWorkspace,
  clearDocumentWorkspaceNavigation,
} from "./document-workspace-state";

interface DocumentWorkspaceProps {
  tree: Parameters<typeof DocumentTree>[0];
  document?: MarkdownDocumentEditorDocument;
  canWrite?: boolean;
  revisions?: WorkbenchDocumentRevision[];
  projects?: Array<{ id: string; name: string }>;
  selectedProjectId?: string;
}

function useServerTree(serverTree: DocumentWorkspaceProps["tree"]) {
  const [tree, setTree] = useState(serverTree);
  const [trackedTree, setTrackedTree] = useState(serverTree);
  if (trackedTree !== serverTree) {
    setTrackedTree(serverTree);
    setTree(serverTree);
  }
  return [tree, setTree] as const;
}

export function DocumentWorkspace({ tree: serverTree, document: initialDocument, canWrite = false, revisions: initialRevisions, projects = [], selectedProjectId }: DocumentWorkspaceProps) {
  const [tree, setTree] = useServerTree(serverTree);
  const [document, setDocument] = useState(initialDocument);
  const [revisions, setRevisions] = useState(initialRevisions ?? []);
  const [revisionSeed, setRevisionSeed] = useState(initialRevisions);
  const [metadataPending, setMetadataPending] = useState(false);
  const [metadataError, setMetadataError] = useState(false);
  const [metadataRetry, setMetadataRetry] = useState(0);
  const [documentError, setDocumentError] = useState(false);
  const navigation = useRef<AbortController | null>(null);
  const revisionRequest = useRef<AbortController | null>(null);
  const revisionPreference = useRef(false);
  const [currentProjectId, setCurrentProjectId] = useState<string | undefined>(selectedProjectId ?? initialDocument?.projectId ?? undefined);
  const [loading, setLoading] = useState(false);
  // Semantic server generation accepts refreshed content and empty-project routes,
  // while equivalent parent rerenders preserve a locally selected document.
  const serverGeneration = JSON.stringify([serverTree.spaceId, selectedProjectId, initialDocument, initialRevisions]);
  const initialDocumentSnapshot = useMemo(
    () => ({ document: initialDocument, revisions: initialRevisions, selectedProjectId }),
    // References may change without a new server generation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [serverGeneration],
  );
  const workspaceScopeKey = document?.projectId ? `project:${document.projectId}` : currentProjectId ? `project:${currentProjectId}` : `space:${tree.spaceId}`;
  const documentScopeKey = document ? `${workspaceScopeKey}/${document.id}` : null;
  const shouldRestore = useMemo(
    () => shouldRestoreCurrentDocumentWorkspace(workspaceScopeKey),
    [workspaceScopeKey],
  );
  const [treeOpen, setTreeOpen] = useState(false);
  const [treeCollapsed, setTreeCollapsed] = useState(false);
  const workspaceCleanupTimer = useRef<number | null>(null);
  const [revisionOpen, setRevisionOpen] = useState((initialRevisions?.length ?? 0) > 0);
  const [revisionMobileOpen, setRevisionMobileOpen] = useState(false);
  const [selectedRevisionId, setSelectedRevisionId] = useState<string | null>(null);
  const [revisionContentPending, setRevisionContentPending] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    if (!document || revisionSeed !== undefined) {
      queueMicrotask(() => { if (!controller.signal.aborted) { setMetadataPending(false); setMetadataError(false); } });
      return () => controller.abort();
    }
    const documentId = document.id;
    queueMicrotask(() => { if (!controller.signal.aborted) { setMetadataPending(true); setMetadataError(false); } });
    void (async () => {
      try {
        const response = await fetch(`/api/documents/${encodeURIComponent(documentId)}/revisions`, { signal: controller.signal });
        const body = await response.json() as { ok?: boolean; revisions?: WorkbenchDocumentRevision[] };
        if (!response.ok || !body.ok || !Array.isArray(body.revisions)) throw new Error("修订记录加载失败");
        if (controller.signal.aborted) return;
        setRevisions(body.revisions);
        if (!revisionPreference.current) setRevisionOpen(body.revisions.length > 0);
      } catch { if (!controller.signal.aborted) setMetadataError(true); }
      finally { if (!controller.signal.aborted) setMetadataPending(false); }
    })();
    return () => controller.abort();
  }, [document, revisionSeed, metadataRetry]);
  useEffect(() => () => { navigation.current?.abort(); revisionRequest.current?.abort(); }, [initialDocumentSnapshot]);
  function changeRevisionOpen(open: boolean) { revisionPreference.current = true; setRevisionOpen(open); }

  /** The version list ships metadata only. Load the body the first time a
      version is opened, then cache it in the revisions state. */
  async function selectRevision(revisionId: string | null) {
    revisionRequest.current?.abort();
    const controller = new AbortController(); revisionRequest.current = controller;
    setSelectedRevisionId(revisionId);
    setRevisionContentPending(false);
    if (!revisionId || !document) return;
    const target = revisions.find((revision) => revision.id === revisionId);
    if (!target || target.contentLoaded !== false) return;
    setRevisionContentPending(true);
    try {
      const response = await fetch(`/api/documents/${encodeURIComponent(document.id)}/revisions/${encodeURIComponent(revisionId)}`, { signal: controller.signal });
      const body = await response.json() as { ok?: boolean; revision?: WorkbenchDocumentRevision };
      if (!response.ok || !body.ok || !body.revision) throw new Error("版本内容加载失败");
      if (controller.signal.aborted) return;
      const loaded = body.revision;
      setRevisions((current) => current.map((revision) => revision.id === loaded.id ? loaded : revision));
    } catch {
      if (!controller.signal.aborted) setSelectedRevisionId(null);
    } finally {
      if (!controller.signal.aborted) setRevisionContentPending(false);
    }
  }
  const documentCanWrite = document
    ? (tree.groups.find((group) => group.key === (document.projectId ? `project:${document.projectId}` : `space:${tree.spaceId}`))?.canWrite ?? canWrite)
    : canWrite;
  async function selectDocument(documentId: string) {
    navigation.current?.abort();
    const controller = new AbortController(); navigation.current = controller;
    setLoading(true); setDocumentError(false);
    try {
      const response = await fetch(`/api/documents/${encodeURIComponent(documentId)}`, { signal: controller.signal });
      const body = await response.json() as { ok?: boolean; document?: MarkdownDocumentEditorDocument };
      if (!response.ok || !body.ok || !body.document) throw new Error("文档加载失败");
      if (controller.signal.aborted) return;
      revisionRequest.current?.abort();
      setSelectedRevisionId(null); setRevisionContentPending(false);
      setDocument(body.document); setRevisions([]); setRevisionSeed(undefined);
      setCurrentProjectId(body.document.projectId ?? undefined);
      window.history.replaceState({}, "", `/documents/${encodeURIComponent(documentId)}`);
    } catch { if (!controller.signal.aborted) setDocumentError(true); }
    finally { if (!controller.signal.aborted) setLoading(false); }
  }

  async function selectProject(projectId: string | null) {
    navigation.current?.abort();
    const controller = new AbortController(); navigation.current = controller;
    setLoading(true); setDocumentError(false);
    try {
      const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
      const response = await fetch(`/api/spaces/${encodeURIComponent(tree.spaceId)}/document-tree${query}`, { signal: controller.signal });
      const body = await response.json() as { ok?: boolean; tree?: typeof tree };
      if (!response.ok || !body.ok || !body.tree) throw new Error("项目目录加载失败");
      if (controller.signal.aborted) return;
      revisionRequest.current?.abort();
      setSelectedRevisionId(null); setRevisionContentPending(false);
      setTree(body.tree);
      setDocument(undefined);
      setRevisions([]); setRevisionSeed(undefined);
      setCurrentProjectId(projectId ?? undefined);
      window.history.replaceState({}, "", projectId ? `/documents?project=${encodeURIComponent(projectId)}` : "/documents");
    } catch { if (!controller.signal.aborted) setDocumentError(true); }
    finally { if (!controller.signal.aborted) setLoading(false); }
  }

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      const nextDocument = initialDocumentSnapshot.document;
      setDocument(nextDocument);
      setRevisions(nextDocument ? initialDocumentSnapshot.revisions ?? [] : []);
      setRevisionSeed(initialDocumentSnapshot.revisions);
      setSelectedRevisionId(null); setRevisionContentPending(false); setLoading(false);
      setCurrentProjectId(initialDocumentSnapshot.selectedProjectId ?? nextDocument?.projectId ?? undefined);
    });
    return () => { cancelled = true; };
  }, [initialDocumentSnapshot]);

  useEffect(() => {
    if (workspaceCleanupTimer.current !== null) {
      window.clearTimeout(workspaceCleanupTimer.current);
      workspaceCleanupTimer.current = null;
    }
    if (!shouldRestore) {
      clearDocumentWorkspaceSnapshot(workspaceScopeKey);
      clearDocumentWorkspaceSnapshots(`${workspaceScopeKey}/`);
    }
    clearDocumentWorkspaceNavigation(workspaceScopeKey);
    return () => {
      const clearWorkspace = () => {
        workspaceCleanupTimer.current = null;
        if (hasPendingDocumentWorkspaceNavigation(workspaceScopeKey)) return;
        clearDocumentWorkspaceSnapshot(workspaceScopeKey);
        clearDocumentWorkspaceSnapshots(`${workspaceScopeKey}/`);
      };
      if (shouldRestore) {
        workspaceCleanupTimer.current = window.setTimeout(clearWorkspace, 0);
      } else {
        clearWorkspace();
      }
    };
  }, [shouldRestore, workspaceScopeKey]);

  useEffect(() => {
    if (!documentScopeKey) return;
    return () => clearDocumentWorkspaceSnapshot(documentScopeKey);
  }, [documentScopeKey]);

  const projectSwitcher = <DocumentProjectSwitcher projects={projects} {...(currentProjectId ? { selectedProjectId: currentProjectId } : {})} companyDocumentsHref="/documents" onProjectChange={(projectId) => void selectProject(projectId)} />;

  // Reviewed document shell: sidebar / main / revisions share one grid; the
  // collapse toggles switch the grid template instead of remounting panels.
  const workspaceClassName = [
    "dashboard-doc-workspace",
    treeCollapsed ? "is-tree-collapsed" : "is-tree-open",
    revisionOpen && document ? "is-revision-open" : "is-revision-closed",
  ].join(" ");

  return (
    <section className={workspaceClassName} data-doc-workspace="">
      <>
      <aside key={workspaceScopeKey} className="dashboard-doc-sidebar"><DocumentTree {...tree} workspaceScopeKey={workspaceScopeKey} projectSwitcher={projectSwitcher} onCollapse={() => setTreeCollapsed(true)} {...(document ? { activeDocumentId: document.id } : {})} onDocumentSelect={(id) => void selectDocument(id)} /></aside>
      <section className="dashboard-doc-main">
        <button type="button" onClick={() => setTreeOpen(true)} className="dashboard-icon-button absolute left-3 top-3 z-20 lg:hidden" aria-label="打开文档目录"><Menu size={16} /></button>
        {treeCollapsed ? <button type="button" onClick={() => setTreeCollapsed(false)} className="dashboard-icon-button absolute left-3 top-3 z-20 hidden lg:grid" aria-label="展开文档目录" title="展开文档目录"><PanelLeftOpen size={16} /></button> : null}
        {document ? <MarkdownDocumentEditor key={document.id} document={document} canWrite={documentCanWrite} workspaceScopeKey={documentScopeKey ?? document.id} workspaceActions={<>
          <button type="button" onClick={() => changeRevisionOpen(!revisionOpen)} className="dashboard-secondary-button hidden xl:inline-flex" aria-pressed={revisionOpen}><History size={16} />{revisionOpen ? "隐藏修订" : "显示修订"}</button>
          <button type="button" onClick={() => setRevisionMobileOpen(true)} className="dashboard-secondary-button xl:hidden" aria-label="打开修订记录" title="打开修订记录"><History size={16} />修订</button>
        </>} /> : <div className="dashboard-doc-empty"><FileState />{loading ? <small>加载中...</small> : <><strong>选择或创建文档</strong><small>从左侧目录打开空间文档或项目文档。</small></>}</div>}
        {documentError ? <div role="alert">文档加载失败，已保留当前文档。</div> : null}
        {metadataPending ? <div role="status">正在加载修订记录…</div> : null}
        {metadataError ? <div role="alert">修订记录加载失败<button type="button" onClick={() => setMetadataRetry((value) => value + 1)}>重试修订记录</button></div> : null}
      </section>
      <DocumentRevisionPanel revisions={revisions} open={revisionOpen} mobileOpen={revisionMobileOpen} selectedRevisionId={selectedRevisionId} onOpenChange={changeRevisionOpen} onMobileOpenChange={setRevisionMobileOpen} onSelectRevision={(revisionId) => void selectRevision(revisionId)} loading={revisionContentPending} />
      {document && !revisionOpen ? <aside className="dashboard-doc-revisions dashboard-doc-revisions--rail" aria-label="修订记录展开栏"><button type="button" onClick={() => changeRevisionOpen(true)} className="dashboard-icon-button" aria-label="打开修订记录" title="打开修订记录"><PanelRightOpen size={16} /></button></aside> : null}
      {treeOpen ? <div className="fixed inset-0 z-50 lg:hidden"><button type="button" className="absolute inset-0 bg-[#17233a]/45" aria-label="关闭文档目录" onClick={() => setTreeOpen(false)} /><aside className="dashboard-doc-sidebar dashboard-doc-mobile-drawer absolute inset-y-0 left-0 w-[min(88vw,340px)] bg-white shadow-xl"><button type="button" onClick={() => setTreeOpen(false)} className="absolute right-2 top-2 z-10 grid h-8 w-8 place-items-center rounded-md hover:bg-[#f3f4f6]" aria-label="关闭文档目录"><X size={17} /></button><DocumentTree key={workspaceScopeKey} {...tree} workspaceScopeKey={workspaceScopeKey} projectSwitcher={projectSwitcher} {...(document ? { activeDocumentId: document.id } : {})} onDocumentSelect={(id) => { setTreeOpen(false); void selectDocument(id); }} /></aside></div> : null}
      </>
    </section>
  );
}

function FileState() {
  return <div className="mx-auto grid h-12 w-12 place-items-center rounded-md border border-[#ccd5e1] bg-[#f2f5fa] text-2xl text-[#5d6b83]">#</div>;
}
