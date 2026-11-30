"use client";

import { Check, ChevronDown, FolderKanban } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";

export function DocumentProjectSwitcher({
  projects,
  selectedProjectId,
  companyDocumentsHref,
  onProjectChange,
}: {
  projects: Array<{ id: string; name: string }>;
  selectedProjectId?: string;
  companyDocumentsHref: string;
  onProjectChange?: (projectId: string | null) => void;
}) {
  const router = useRouter();
  const menuId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const selectedProject = projects.find((project) => project.id === selectedProjectId) ?? null;

  useEffect(() => {
    if (!open) return;
    function closeOnPointerDown(event: PointerEvent) {
      if (!menuRef.current?.contains(event.target as Node)) setOpen(false);
    }
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", closeOnPointerDown);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnPointerDown);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  function changeProject(projectId: string) {
    const next = projectId === "__company__" ? companyDocumentsHref : `/documents?project=${encodeURIComponent(projectId)}`;
    if (onProjectChange) onProjectChange(projectId === "__company__" ? null : projectId);
    else router.replace(next);
    setOpen(false);
  }

  return (
    <div className="dashboard-doc-scope" ref={menuRef}>
      <button
        type="button"
        className="dashboard-doc-scope__button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={menuId}
        aria-label={`项目范围，当前为 ${selectedProject?.name ?? "全部项目"}`}
        onClick={() => setOpen((value) => !value)}
      >
        <FolderKanban aria-hidden="true" />
        <span>
          <small>项目范围</small>
          <strong>{selectedProject?.name ?? "全部项目"}</strong>
        </span>
        <ChevronDown aria-hidden="true" />
      </button>
      <div id={menuId} className="dashboard-doc-scope__menu" role="listbox" aria-label="切换项目" hidden={!open}>
        <button
          type="button"
          role="option"
          aria-selected={!selectedProject}
          onClick={() => changeProject("__company__")}
        >
          <span>全部项目</span>
          <Check aria-hidden="true" />
        </button>
        {projects.map((project) => (
          <button
            key={project.id}
            type="button"
            role="option"
            aria-selected={selectedProject?.id === project.id}
            onClick={() => changeProject(project.id)}
          >
            <span>{project.name}</span>
            <Check aria-hidden="true" />
          </button>
        ))}
      </div>
    </div>
  );
}
