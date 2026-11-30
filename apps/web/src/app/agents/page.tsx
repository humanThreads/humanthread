import { redirect } from "next/navigation";

/**
 * Agent 中心已并入「组织架构」：智能员工配置在那里统一管理。
 * 保留这条路由做重定向，避免旧链接与书签变成死链。
 */
export default function AgentCenterRedirect() {
  redirect("/team?view=organization");
}
