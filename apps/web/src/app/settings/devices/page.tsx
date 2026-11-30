import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/**
 * 旧 Agent 设备授权页已退役：设备接入由本地网关/Worker 注册接管。
 * 旧书签和桌面深链统一回设置总览，不再暴露个人设备授权入口。
 */
export default async function DeviceSettingsPage(): Promise<never> {
  redirect("/settings");
}
