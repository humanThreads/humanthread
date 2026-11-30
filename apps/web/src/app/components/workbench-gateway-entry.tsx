"use client";

import { RadioTower } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";

/**
 * 顶栏执行网关入口。
 *
 * 入口属于「全局导航」，不该要求 45 个页面各自把摘要传进 Shell——那正是上一版
 * 只在 /dashboard 生效的原因。这里改为组件自己挂载后拉取一次摘要：
 *
 * - 权限由 /api/gateways/summary 权威判定：无权限时返回空摘要，不渲染入口；
 * - 拉取失败时保持静默不渲染，绝不因为导航组件出错影响页面主体；
 * - 状态用可访问文字表达（异常数量写进 aria-label），不只依赖颜色。
 */
export interface WorkbenchGatewaySummary {
  totalGroups: number;
  abnormalGroups: number;
  companies: number;
}

export function WorkbenchGatewayEntry() {
  const [summary, setSummary] = useState<WorkbenchGatewaySummary | null>(null);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    fetch("/api/gateways/summary", { signal: controller.signal, cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((payload: { summary?: WorkbenchGatewaySummary } | null) => {
        if (!cancelled && payload?.summary) setSummary(payload.summary);
      })
      .catch(() => {
        // 导航组件的失败不打扰页面：入口退化为不显示。
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, []);

  // 权限由服务端 API 权威判定：无权限时返回空摘要，入口不渲染。
  if (!summary || summary.totalGroups === 0 || summary.companies === 0) return null;

  const tone = summary.abnormalGroups > 0 ? "warning" : "positive";
  const label = tone === "warning"
    ? `执行网关，${summary.totalGroups} 组，${summary.abnormalGroups} 组异常`
    : `执行网关，${summary.totalGroups} 组，全部在线`;

  return <Link
    className="dashboard-header-icon dashboard-header-icon--gateway"
    href="/gateways"
    aria-label={label}
    title={label}
    data-gateway-tone={tone}
  >
    <RadioTower aria-hidden="true" />
    <span
      className={tone === "warning"
        ? "dashboard-header-icon__dot dashboard-header-icon__dot--warning"
        : "dashboard-header-icon__dot dashboard-header-icon__dot--positive"}
      aria-hidden="true"
    />
  </Link>;
}
