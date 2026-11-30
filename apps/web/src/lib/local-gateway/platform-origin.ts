export function resolvePlatformOrigin(request: Request): string {
  const requestUrl = new URL(request.url);
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim()
    || request.headers.get("host")?.split(",")[0]?.trim();
  const forwardedProto = request.headers.get("x-forwarded-proto")
    ?.split(",")
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value === "http" || value === "https")
    .at(-1);
  if (!forwardedHost) return requestUrl.origin;
  const origin = new URL(requestUrl.origin);
  origin.host = forwardedHost;
  if (!forwardedHost.includes(":")) origin.port = "";
  origin.protocol = forwardedProto === "http" || !forwardedProto
    ? forwardedProto ? "http:" : "https:"
    : "https:";
  return origin.origin;
}
