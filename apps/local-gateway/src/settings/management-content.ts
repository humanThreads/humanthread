/**
 * 浏览器导航（Accept: text/html）和 fetch/JSON 客户端共享同一批管理路径。
 * 控制台页面优先，只有显式 JSON 请求才走数据接口，否则 /management/model-sites
 * 这类页面会被 JSON 路由拦截成一段裸 JSON。
 */
export function prefersManagementJson(input: {
  accept: string | null;
  format: string | null;
}): boolean {
  if (input.format === "json") return true;
  const accept = (input.accept ?? "").toLowerCase();
  if (!accept.includes("application/json")) return false;
  return !accept.includes("text/html");
}

/** 浏览器导航（含 text/html）优先渲染页面；其他 Accept（含 curl 默认通配 Accept）走数据接口。 */
export function isHtmlNavigation(accept: string | null): boolean {
  return typeof accept === "string" && /\btext\/html\b/iu.test(accept);
}
