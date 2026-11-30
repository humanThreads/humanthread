"use client";

import {
  DndContext,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { animate } from "animejs";
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  FilePlus2,
  FileText,
  Folder,
  FolderKanban,
  FolderPlus,
  Move,
  PanelLeftClose,
  Pencil,
  RotateCcw,
  Trash2,
  ShieldCheck,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type {
  WorkbenchDocumentDirectoryItem,
  WorkbenchDocumentTreeGroup,
  WorkbenchDocumentTreeItem,
} from "../../lib/workbench/workbench-documents";
import { DocumentTreeDialog } from "./document-tree-dialog";
import { DocumentPermissionDialog } from "./document-permission-dialog";
import {
  buildDocumentTreeRequest,
  mapDocumentTreeError,
  type DocumentTreeCommand,
  type DocumentTreeCommandValues,
  type DocumentTreeData,
  type DocumentTreeInteractionError,
} from "./document-tree-interactions";
import {
  DocumentTreeItemMenu,
  type DocumentTreeMenuCommand,
} from "./document-tree-item-menu";
import {
  handoffDocumentWorkspaceNavigation,
  readDocumentWorkspaceSnapshot,
  shouldRestoreCurrentDocumentWorkspace,
  writeDocumentWorkspaceSnapshot,
} from "./document-workspace-state";

export const DOCUMENT_TREE_GROUP_LABELS = ["空间文档", "项目文档", "回收站"] as const;

interface DocumentTreeProps {
  spaceId: string;
  workspaceScopeKey?: string;
  groups: WorkbenchDocumentTreeGroup[];
  trash: WorkbenchDocumentTreeItem[];
  activeDocumentId?: string;
  onDocumentSelect?: (documentId: string) => void;
  projectSwitcher?: ReactNode;
  onCollapse?: () => void;
}

interface CommandResponse {
  ok?: boolean;
  error?: string;
  document?: { id?: string };
}

type DocumentNavigationHandler = (group: WorkbenchDocumentTreeGroup, targetPathname: string) => void;

function isPrimaryDocumentNavigation(event: MouseEvent<HTMLAnchorElement>) {
  return !event.defaultPrevented
    && event.button === 0
    && !event.metaKey
    && !event.ctrlKey
    && !event.shiftKey
    && !event.altKey
    && (!event.currentTarget.target || event.currentTarget.target === "_self");
}

function HeaderButton({ label, children, onClick }: { label: string; children: ReactNode; onClick(): void }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      className="dashboard-icon-button shrink-0"
    >
      {children}
    </button>
  );
}

function directoryCommands(input: {
  directory: WorkbenchDocumentDirectoryItem;
  groupKey: string;
  siblingIndex: number;
  siblingCount: number;
}): DocumentTreeMenuCommand[] {
  const { directory, groupKey, siblingIndex, siblingCount } = input;
  return [
    { command: { type: "create-directory", groupKey, parentId: directory.id }, label: "新建子文件夹", icon: <FolderPlus size={14} /> },
    { command: { type: "create-document", groupKey, directoryId: directory.id }, label: "在此新建文档", icon: <FilePlus2 size={14} /> },
    { command: { type: "rename-directory", groupKey, directoryId: directory.id }, label: "重命名", icon: <Pencil size={14} /> },
    { command: { type: "move-directory", groupKey, directoryId: directory.id }, label: "移动", icon: <Move size={14} /> },
    { command: { type: "reorder-directory", groupKey, directoryId: directory.id, direction: "up" }, label: "上移", icon: <ArrowUp size={14} />, disabled: siblingIndex === 0 },
    { command: { type: "reorder-directory", groupKey, directoryId: directory.id, direction: "down" }, label: "下移", icon: <ArrowDown size={14} />, disabled: siblingIndex === siblingCount - 1 },
    { command: { type: "delete-directory", groupKey, directoryId: directory.id }, label: "删除空文件夹", icon: <Trash2 size={14} />, destructive: true },
    { command: { type: "manage-permission", groupKey, targetId: directory.id, targetType: "directory" }, label: "授权", icon: <ShieldCheck size={14} /> },
  ];
}

function documentCommands(input: {
  document: WorkbenchDocumentTreeItem;
  groupKey: string;
  siblingIndex: number;
  siblingCount: number;
}): DocumentTreeMenuCommand[] {
  const { document, groupKey, siblingIndex, siblingCount } = input;
  return [
    { command: { type: "move-document", groupKey, documentId: document.id }, label: "移动", icon: <Move size={14} /> },
    { command: { type: "reorder-document", groupKey, documentId: document.id, direction: "up" }, label: "上移", icon: <ArrowUp size={14} />, disabled: siblingIndex === 0 },
    { command: { type: "reorder-document", groupKey, documentId: document.id, direction: "down" }, label: "下移", icon: <ArrowDown size={14} />, disabled: siblingIndex === siblingCount - 1 },
    { command: { type: "trash-document", groupKey, documentId: document.id }, label: "移入回收站", icon: <Trash2 size={14} />, destructive: true },
    { command: { type: "manage-permission", groupKey, targetId: document.id, targetType: "document" }, label: "授权", icon: <ShieldCheck size={14} /> },
  ];
}

function DirectoryNode({
  directory,
  group,
  documents,
  directories,
  activeDocumentId,
  siblingIndex,
  siblingCount,
  onCommand,
  onDocumentNavigate,
  onDocumentSelect,
  expandedDirectoryIds,
  onToggleDirectory,
}: {
  directory: WorkbenchDocumentDirectoryItem;
  group: WorkbenchDocumentTreeGroup;
  documents: WorkbenchDocumentTreeItem[];
  directories: WorkbenchDocumentDirectoryItem[];
  activeDocumentId?: string;
  siblingIndex: number;
  siblingCount: number;
  onCommand(command: DocumentTreeCommand): void;
  onDocumentNavigate: DocumentNavigationHandler;
  onDocumentSelect?: (documentId: string) => void;
  expandedDirectoryIds: Set<string>;
  onToggleDirectory(id: string): void;
}) {
  const open = expandedDirectoryIds.has(directory.id);
  const contentRef = useRef<HTMLDivElement>(null);
  const { attributes, listeners, setNodeRef: setDragNodeRef, transform, isDragging } = useDraggable({
    id: `directory:${directory.id}`,
    data: { id: directory.id, groupKey: group.key, type: "directory" },
    disabled: !group.canWrite,
  });
  const { setNodeRef: setDropNodeRef, isOver } = useDroppable({
    id: `drop:${directory.id}`,
    data: { directoryId: directory.id, groupKey: group.key },
    disabled: !group.canWrite,
  });
  const children = directories.filter((item) => item.parentId === directory.id);
  const childDocuments = documents.filter((item) => item.directoryId === directory.id);

  function setNodeRef(node: HTMLDivElement | null) {
    setDragNodeRef(node);
    setDropNodeRef(node);
  }

  function toggle() {
    onToggleDirectory(directory.id);
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches && contentRef.current) {
      animate(contentRef.current, { opacity: [0.4, 1], duration: 180 });
    }
  }

  return (
    <div
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      role="treeitem"
      aria-expanded={open}
      aria-selected={false}
      className={["dashboard-doc-folder", isOver ? "is-drop-target" : "", isDragging ? "is-dragging" : ""].filter(Boolean).join(" ")}
      style={{
        transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined,
        opacity: isDragging ? 0.55 : 1,
      }}
    >
      <button type="button" onClick={toggle} className="dashboard-doc-folder__head" aria-expanded={open} aria-label={open ? "收起目录" : "展开目录"}>
        <Folder aria-hidden="true" />
        <span>{directory.name}</span>
        <em>{children.length + childDocuments.length}</em>
        <ChevronRight aria-hidden="true" className={open ? "dashboard-doc-folder__caret is-open" : "dashboard-doc-folder__caret"} />
      </button>
      {(group.canManage ?? group.canWrite) ? (
        <div className="dashboard-doc-folder__actions">
          <DocumentTreeItemMenu
            item={{ id: directory.id, label: directory.name }}
            commands={directoryCommands({ directory, groupKey: group.key, siblingIndex, siblingCount })}
            onCommand={onCommand}
          />
        </div>
      ) : null}
      {open ? (
        <div ref={contentRef} className="dashboard-doc-folder__docs">
          {children.map((child, index) => (
            <DirectoryNode
              key={child.id}
              directory={child}
              group={group}
              directories={directories}
              documents={documents}
              {...(activeDocumentId ? { activeDocumentId } : {})}
              siblingIndex={index}
              siblingCount={children.length}
              onCommand={onCommand}
              onDocumentNavigate={onDocumentNavigate}
              {...(onDocumentSelect ? { onDocumentSelect } : {})}
              expandedDirectoryIds={expandedDirectoryIds}
              onToggleDirectory={onToggleDirectory}
            />
          ))}
          {childDocuments.map((document, index) => (
            <DocumentNode
              key={document.id}
              document={document}
              group={group}
              active={document.id === activeDocumentId}
              siblingIndex={index}
              siblingCount={childDocuments.length}
              onCommand={onCommand}
              onDocumentNavigate={onDocumentNavigate}
              {...(onDocumentSelect ? { onDocumentSelect } : {})}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function DocumentNode({ document, group, active, siblingIndex, siblingCount, onCommand, onDocumentNavigate, onDocumentSelect }: {
  document: WorkbenchDocumentTreeItem;
  group: WorkbenchDocumentTreeGroup;
  active: boolean;
  siblingIndex: number;
  siblingCount: number;
  onCommand(command: DocumentTreeCommand): void;
  onDocumentNavigate: DocumentNavigationHandler;
  onDocumentSelect?: (documentId: string) => void;
}) {
  const { listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: `document:${document.id}`,
    data: { id: document.id, groupKey: group.key, type: "document" },
    disabled: !group.canWrite,
  });

  return (
    <div
      ref={setNodeRef}
      {...listeners}
      className={["dashboard-doc-item", active ? "is-current" : "", isDragging ? "is-dragging" : ""].filter(Boolean).join(" ")}
      style={{
        transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined,
        opacity: isDragging ? 0.55 : 1,
      }}
    >
      <FileText aria-hidden="true" />
      <Link
        href={`/documents/${document.id}`}
        className="dashboard-doc-item__body"
        aria-label={document.title}
        onClick={(event) => {
          if (isPrimaryDocumentNavigation(event)) {
            if (onDocumentSelect) {
              event.preventDefault();
              onDocumentSelect(document.id);
            } else onDocumentNavigate(group, `/documents/${document.id}`);
          }
        }}
      >
        <strong>{document.title}</strong>
        <small title={document.path}>{document.path}</small>
      </Link>
      {(group.canManage ?? group.canWrite) ? (
        <div className="dashboard-doc-item__actions">
          <DocumentTreeItemMenu
            item={{ id: document.id, label: document.title }}
            commands={documentCommands({ document, groupKey: group.key, siblingIndex, siblingCount })}
            onCommand={onCommand}
          />
        </div>
      ) : null}
    </div>
  );
}

function successMessage(command: DocumentTreeCommand) {
  switch (command.type) {
    case "create-directory": return "文件夹已创建";
    case "create-document": return "文档已创建";
    case "rename-directory": return "文件夹已重命名";
    case "move-directory": return "文件夹已移动";
    case "delete-directory": return "文件夹已删除";
    case "move-document": return "文档已移动";
    case "trash-document": return "文档已移入回收站";
    case "restore-document": return "文档已恢复";
    case "reorder-directory": return "文件夹顺序已更新";
    case "reorder-document": return "文档顺序已更新";
    case "manage-permission": return "权限设置已更新";
  }
}

function opensDialog(command: DocumentTreeCommand) {
  return command.type !== "reorder-directory" && command.type !== "reorder-document";
}

export function DocumentTree({ spaceId, workspaceScopeKey = `space:${spaceId}`, groups, trash, activeDocumentId, onDocumentSelect, projectSwitcher, onCollapse }: DocumentTreeProps) {
  const router = useRouter();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const tree: DocumentTreeData = { spaceId, groups, trash };
  const visibleDirectoryIds = useMemo(
    () => new Set(groups.flatMap((group) => group.directories.map((directory) => directory.id))),
    [groups],
  );
  const [command, setCommand] = useState<DocumentTreeCommand | null>(null);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [dialogError, setDialogError] = useState<DocumentTreeInteractionError | null>(null);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [trashOpen, setTrashOpen] = useState(false);
  const shouldRestore = useMemo(
    () => shouldRestoreCurrentDocumentWorkspace(workspaceScopeKey),
    [workspaceScopeKey],
  );
  const [storedExpandedDirectoryIds, setStoredExpandedDirectoryIds] = useState<Set<string>>(() => {
    if (typeof window === "undefined") return new Set();
    const snapshot = readDocumentWorkspaceSnapshot(workspaceScopeKey, window.sessionStorage, shouldRestore);
    return new Set(snapshot?.expandedDirectoryIds ?? []);
  });
  const expandedDirectoryIds = useMemo(
    () => new Set([...storedExpandedDirectoryIds].filter((id) => visibleDirectoryIds.has(id))),
    [storedExpandedDirectoryIds, visibleDirectoryIds],
  );

  useEffect(() => {
    if (shouldRestore && expandedDirectoryIds.size !== storedExpandedDirectoryIds.size) {
      writeDocumentWorkspaceSnapshot(workspaceScopeKey, { expandedDirectoryIds: [...expandedDirectoryIds] });
    }
  }, [expandedDirectoryIds, shouldRestore, storedExpandedDirectoryIds, workspaceScopeKey]);

  function toggleDirectory(id: string) {
    setStoredExpandedDirectoryIds((current) => {
      const next = new Set([...current].filter((currentId) => visibleDirectoryIds.has(currentId)));
      if (next.has(id)) next.delete(id);
      else next.add(id);
      writeDocumentWorkspaceSnapshot(workspaceScopeKey, { expandedDirectoryIds: [...next] });
      return next;
    });
  }

  function recordDocumentNavigation(group: WorkbenchDocumentTreeGroup, targetPathname: string) {
    const targetScopeKey = group.projectId ? `project:${group.projectId}` : `space:${group.spaceId}`;
    const isSpaceWorkspace = workspaceScopeKey === "space" || workspaceScopeKey.startsWith("space:");
    if (workspaceScopeKey !== targetScopeKey && !isSpaceWorkspace) return;
    handoffDocumentWorkspaceNavigation(workspaceScopeKey, targetScopeKey, targetPathname);
  }

  useEffect(() => {
    if (!toast) return;
    const timeout = window.setTimeout(() => setToast(null), 3200);
    return () => window.clearTimeout(timeout);
  }, [toast]);

  function selectCommand(nextCommand: DocumentTreeCommand) {
    setDialogError(null);
    setTreeError(null);
    if (nextCommand.type === "manage-permission" || opensDialog(nextCommand)) {
      setCommand(nextCommand);
    } else {
      void executeCommand(nextCommand, {}, "tree");
    }
  }

  async function executeCommand(
    nextCommand: DocumentTreeCommand,
    values: DocumentTreeCommandValues,
    errorSurface: "dialog" | "tree",
  ) {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setDialogError(null);
    setTreeError(null);
    try {
      const request = buildDocumentTreeRequest({ command: nextCommand, values, tree });
      const response = await fetch(request.path, request.init);
      const body = await response.json().catch(() => ({ ok: false, error: "Invalid response" })) as CommandResponse;
      if (!response.ok || !body.ok) throw new Error(body.error ?? "Document tree request failed");

      setToast(successMessage(nextCommand));
      setCommand(null);
      if (nextCommand.type === "create-document" && body.document?.id) {
        router.push(`/documents/${body.document.id}`);
      } else if (nextCommand.type === "trash-document" && nextCommand.documentId === activeDocumentId) {
        router.push("/documents");
      } else {
        router.refresh();
      }
    } catch (caught) {
      const mapped = mapDocumentTreeError(caught instanceof Error ? caught.message : "Network request failed");
      if (errorSurface === "dialog") {
        setDialogError(mapped);
        setCommand(nextCommand);
      } else {
        setTreeError(mapped.message);
      }
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }

  async function onDragEnd(event: DragEndEvent) {
    const active = event.active.data.current as { id: string; groupKey: string; type: "directory" | "document" } | undefined;
    const over = event.over?.data.current as { directoryId: string | null; groupKey: string } | undefined;
    if (!active || !over) return;
    if (active.groupKey !== over.groupKey) {
      setTreeError("目录和文档只能在同一空间或项目内移动。");
      return;
    }
    const nextCommand: DocumentTreeCommand = active.type === "directory"
      ? { type: "move-directory", groupKey: active.groupKey, directoryId: active.id }
      : { type: "move-document", groupKey: active.groupKey, documentId: active.id };
    await executeCommand(nextCommand, { directoryId: over.directoryId }, "tree");
  }

  const writableGroup = groups.find((group) => group.canWrite) ?? null;
  const documentCount = groups.reduce((total, group) => total + group.documents.length, 0);

  return (
    <DndContext sensors={sensors} onDragEnd={(event) => void onDragEnd(event)}>
      <header className="dashboard-doc-sidebar__head">
        {projectSwitcher}
        <div className="dashboard-doc-sidebar__actions">
          {writableGroup ? (
            <>
              <HeaderButton
                label="新建文档"
                onClick={() => selectCommand({ type: "create-document", groupKey: writableGroup.key, directoryId: null })}
              ><FilePlus2 size={14} /></HeaderButton>
              <HeaderButton
                label="新建目录"
                onClick={() => selectCommand({ type: "create-directory", groupKey: writableGroup.key, parentId: null })}
              ><FolderPlus size={14} /></HeaderButton>
            </>
          ) : null}
          {onCollapse ? <HeaderButton label="收起文档目录" onClick={onCollapse}><PanelLeftClose size={14} /></HeaderButton> : null}
        </div>
      </header>
      {treeError ? <div role="alert" className="dashboard-doc-tree__error">{treeError}</div> : null}
      <div className="dashboard-doc-tree" role="tree" aria-label="文档目录">
        {groups.map((group, groupIndex) => {
          const rootDirectories = group.directories.filter((item) => !item.parentId);
          const rootDocuments = group.documents.filter((item) => !item.directoryId);
          return (
            <DocumentTreeGroupSection
              key={group.key}
              group={group}
              groupIndex={groupIndex}
              rootDirectories={rootDirectories}
              rootDocuments={rootDocuments}
              {...(activeDocumentId ? { activeDocumentId } : {})}
              onCommand={selectCommand}
              onDocumentNavigate={recordDocumentNavigation}
              {...(onDocumentSelect ? { onDocumentSelect } : {})}
              expandedDirectoryIds={expandedDirectoryIds}
              onToggleDirectory={toggleDirectory}
            />
          );
        })}
        {trashOpen ? (
          <section className="dashboard-doc-trash-list" aria-label="回收站文档">
            {trash.map((document) => {
              const group = groups.find((item) => item.key === document.groupKey);
              return (
                <div key={document.id} className="dashboard-doc-item">
                  <FileText aria-hidden="true" />
                  <span className="dashboard-doc-item__body"><strong>{document.title}</strong><small>已删除</small></span>
                  {group?.canWrite ? (
                    <div className="dashboard-doc-item__actions">
                      <DocumentTreeItemMenu
                        item={{ id: document.id, label: document.title }}
                        commands={[{
                          command: { type: "restore-document", groupKey: document.groupKey, documentId: document.id },
                          label: "恢复文档",
                          icon: <RotateCcw size={14} />,
                        }]}
                        onCommand={selectCommand}
                      />
                    </div>
                  ) : null}
                </div>
              );
            })}
            {trash.length === 0 ? <p className="dashboard-doc-tree__empty">回收站为空</p> : null}
          </section>
        ) : null}
      </div>
      <footer className="dashboard-doc-sidebar__foot">
        <button
          type="button"
          className={trashOpen ? "dashboard-doc-trash is-active" : "dashboard-doc-trash"}
          aria-expanded={trashOpen}
          aria-label={trashOpen ? "收起回收站" : "展开回收站"}
          onClick={() => setTrashOpen((value) => !value)}
        >
          <Trash2 aria-hidden="true" />
          <span>回收站</span>
          <em>{trash.length}</em>
        </button>
        <span>{documentCount} 个文档</span>
      </footer>
      {toast ? <div role="status" className="dashboard-doc-tree__toast">{toast}</div> : null}
      {command && command.type !== "manage-permission" ? (
      <DocumentTreeDialog
          key={JSON.stringify(command)}
          command={command}
          tree={tree}
          pending={pending}
          error={dialogError}
          onClose={() => {
            if (!pendingRef.current) {
              setCommand(null);
              setDialogError(null);
            }
          }}
          onSubmit={(values) => executeCommand(command, values, "dialog")}
      />
      ) : null}
      {command?.type === "manage-permission" ? <DocumentPermissionDialog open targetId={command.targetId} targetType={command.targetType} spaceId={spaceId} onClose={() => setCommand(null)} /> : null}
    </DndContext>
  );
}

function DocumentTreeGroupSection({ group, groupIndex, rootDirectories, rootDocuments, activeDocumentId, onCommand, onDocumentNavigate, onDocumentSelect, expandedDirectoryIds, onToggleDirectory }: {
  group: WorkbenchDocumentTreeGroup;
  groupIndex: number;
  rootDirectories: WorkbenchDocumentDirectoryItem[];
  rootDocuments: WorkbenchDocumentTreeItem[];
  activeDocumentId?: string;
  onCommand(command: DocumentTreeCommand): void;
  onDocumentNavigate: DocumentNavigationHandler;
  onDocumentSelect?: (documentId: string) => void;
  expandedDirectoryIds: Set<string>;
  onToggleDirectory(id: string): void;
}) {
  const { setNodeRef, isOver } = useDroppable({
    id: `root:${group.key}`,
    data: { directoryId: null, groupKey: group.key },
    disabled: !group.canWrite,
  });
  return (
    <section ref={setNodeRef} className={isOver ? "dashboard-doc-project-group is-drop-target" : "dashboard-doc-project-group"}>
      <p className="dashboard-doc-project-group__head">
        <FolderKanban aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{groupIndex === 0 ? "空间文档" : group.label}</span>
        <em>{group.directories.length + group.documents.length}</em>
      </p>
      {rootDirectories.map((directory, index) => (
        <DirectoryNode
          key={directory.id}
          directory={directory}
          group={group}
          directories={group.directories}
          documents={group.documents}
          {...(activeDocumentId ? { activeDocumentId } : {})}
          siblingIndex={index}
          siblingCount={rootDirectories.length}
          onCommand={onCommand}
          onDocumentNavigate={onDocumentNavigate}
          {...(onDocumentSelect ? { onDocumentSelect } : {})}
          expandedDirectoryIds={expandedDirectoryIds}
          onToggleDirectory={onToggleDirectory}
        />
      ))}
      {rootDocuments.map((document, index) => (
        <DocumentNode
          key={document.id}
          document={document}
          group={group}
          active={document.id === activeDocumentId}
          siblingIndex={index}
          siblingCount={rootDocuments.length}
          onCommand={onCommand}
          onDocumentNavigate={onDocumentNavigate}
          {...(onDocumentSelect ? { onDocumentSelect } : {})}
        />
      ))}
      {rootDirectories.length === 0 && rootDocuments.length === 0 ? <p className="dashboard-doc-tree__empty">暂无文档</p> : null}
    </section>
  );
}
