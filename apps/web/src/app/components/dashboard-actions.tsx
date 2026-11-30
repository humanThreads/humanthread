"use client";

import { Plus, SlidersHorizontal } from "lucide-react";
import Link from "next/link";

export function DashboardActions({ spaceKey }: { spaceKey: string }) {
  return (
    <>
      <Link className="dashboard-secondary-button" href={`/tasks?spaceKey=${encodeURIComponent(spaceKey)}`}>
        <SlidersHorizontal aria-hidden="true" />
        筛选
      </Link>
      <Link className="dashboard-primary-button" href={`/tasks?spaceKey=${encodeURIComponent(spaceKey)}&create=1`}>
        <Plus aria-hidden="true" />
        创建任务
      </Link>
    </>
  );
}
