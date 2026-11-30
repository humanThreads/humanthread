import { prisma } from "@humanthread/db";

export function pluginCommandSuccess(result: unknown, status = 200): Response {
  return Response.json({ ok: true, result }, { status });
}

export function pluginCommandFailure(error: unknown): Response {
  const message = error instanceof Error ? error.message : "Plugin installation request failed";
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
  const validationFailure = error && typeof error === "object" && "issues" in error && Array.isArray(error.issues);
  const status = message === "Workbench API authentication required"
    ? 401
    : code === "authorization_denied" || code === "plugin_installation_unauthorized"
      || code === "plugin_project_scope_mismatch" ? 403
      : code === "plugin_installation_not_found" || code === "plugin_version_not_found"
        || code === "plugin_installation_version_not_found" || code === "plugin_trust_root_not_found" ? 404
        : code === "plugin_storage_not_configured" ? 503
        : code === "plugin_installation_conflict" || code === "plugin_install_revision_conflict"
          || code === "plugin_command_in_progress" || code === "plugin_version_digest_conflict"
          || code === "plugin_project_grant_conflict" || code === "plugin_trust_root_conflict" ? 409
          : code === "plugin_version_incompatible" ? 422
            : code === "plugin_validation_failed" || validationFailure ? 400
              : code === "plugin_signature_invalid" || code === "plugin_signature_untrusted"
                || code === "plugin_trust_root_expired" || code === "plugin_trust_root_not_yet_valid"
                || code === "plugin_trust_root_revoked" ? 422 : 500;
  // 500 也必须保留真实错误码：全部泛化成 internal_error 会让线上故障无从定位。
  const errorCode = status === 401 ? "authentication_required" : code ?? (status === 500 ? "internal_error" : "invalid_request");
  // 500 时对外只给安全提示，避免泄漏内部路径/凭据；错误码已足够定位。
  const safeMessage = status === 500
    ? `插件操作失败（${errorCode}），请联系管理员查看服务端日志`
    : message;
  return Response.json({
    ok: false,
    errorCode,
    message: safeMessage,
  }, { status });
}

export async function resolvePluginCompanyRole(input: {
  userId: string;
  companyId: string;
}): Promise<"owner" | "admin" | "member" | "viewer" | null> {
  const membership = await prisma.companyMember.findFirst({
    where: { userId: input.userId, companyId: input.companyId, status: "active" },
    select: { role: true },
  });
  return membership?.role === "owner" || membership?.role === "admin" || membership?.role === "member"
    || membership?.role === "viewer" ? membership.role : null;
}
