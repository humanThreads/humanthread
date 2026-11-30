"use client";

import { CirclePlay, GripVertical, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

export interface DispatchDockTeam {
  id: string;
  name: string;
  projectId: string;
  projectName: string;
  publishedVersion: number;
}

const dockWidth = 300;
const dockMargin = 20;

/**
 * A draggable dock for dispatching work, modelled on the DSH agent session
 * window: it floats above the workbench, can be moved anywhere, and carries the
 * cross-team dispatch entry so the feature is not buried inside a project's
 * nested tabs. Rendering it collapsed keeps the workspace unobstructed.
 */
export function DispatchDock({ teams }: { teams: readonly DispatchDockTeam[] }) {
  const [open, setOpen] = useState(false);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dragStart = useRef<{ x: number; y: number; baseX: number; baseY: number } | null>(null);
  const dragged = useRef(false);

  const beginDrag = useCallback((event: React.MouseEvent) => {
    event.preventDefault();
    dragged.current = false;
    dragStart.current = { x: event.clientX, y: event.clientY, baseX: offset.x, baseY: offset.y };
    const move = (next: MouseEvent) => {
      const start = dragStart.current;
      if (!start) return;
      const deltaX = next.clientX - start.x;
      const deltaY = next.clientY - start.y;
      if (Math.abs(deltaX) > 3 || Math.abs(deltaY) > 3) dragged.current = true;
      // Keep the panel reachable: never let it leave the viewport.
      const maxLeft = -(window.innerWidth - dockWidth - dockMargin * 2);
      const maxUp = -(window.innerHeight - 240);
      setOffset({
        x: Math.min(0, Math.max(maxLeft, start.baseX + deltaX)),
        y: Math.min(0, Math.max(maxUp, start.baseY + deltaY)),
      });
    };
    const up = () => {
      dragStart.current = null;
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }, [offset.x, offset.y]);

  if (!open) {
    return <button
      type="button"
      aria-label="派发任务"
      className="dashboard-dispatch-dock__orb"
      style={{ transform: `translate(${offset.x}px, ${offset.y}px)` }}
      onMouseDown={beginDrag}
      onClick={() => {
        if (dragged.current) { dragged.current = false; return; }
        setOpen(true);
      }}
    >
      <CirclePlay aria-hidden="true" />
      <span>派发</span>
    </button>;
  }

  return (
    <section
      aria-label="派发悬浮窗"
      className="dashboard-dispatch-dock is-open"
      style={{ transform: `translate(${offset.x}px, ${offset.y}px)` }}
    >
      <div className="dashboard-dispatch-dock__head">
        <button type="button" aria-label="拖动窗口" className="dashboard-dispatch-dock__grip" onMouseDown={beginDrag}>
          <GripVertical aria-hidden="true" className="size-4" />
        </button>
        <button type="button" className="dashboard-dispatch-dock__toggle" aria-expanded={open} onClick={() => setOpen(false)}>
          <CirclePlay aria-hidden="true" className="size-4" />派发任务
        </button>
        <button type="button" aria-label="收起派发悬浮窗" className="dashboard-dispatch-dock__close" onClick={() => setOpen(false)}>
          <X aria-hidden="true" className="size-4" />
        </button>
      </div>
      {teams.length ? (
        <>
          {teams.some((team) => !team.publishedVersion) ? <p className="dashboard-dispatch-dock__note">未发布的团队还不能派发，需要先在团队设计器里发布版本。</p> : null}
          <nav aria-label="派发选择团队" className="dashboard-dispatch-dock__list">
            {teams.map((team) => {
              const publishable = team.publishedVersion > 0;
              return publishable
                ? <Link key={team.id} href={`/projects/${encodeURIComponent(team.projectId)}/smart-teams?view=dispatch&team=${team.id}`}>
                    <strong>{team.name}</strong>
                    <small>{team.projectName} · 已发布 v{team.publishedVersion}</small>
                  </Link>
                : <Link key={team.id} className="is-draft" href={`/projects/${encodeURIComponent(team.projectId)}/smart-teams?view=designer&team=${team.id}`}>
                    <strong>{team.name}</strong>
                    <small>{team.projectName} · 未发布 · 去发布</small>
                  </Link>;
            })}
          </nav>
        </>
      ) : (
        <div className="dashboard-dispatch-dock__empty">
          <p>还没有团队，无法派发。</p>
          <Link href="/team">到「团队」创建团队</Link>
        </div>
      )}
    </section>
  );
}
