import { WEB_SESSION_COOKIE } from "./web-session-cookie";
import { resolveActiveWebSessionIdentity } from "./web-session-store";
import type { WorkbenchSessionAccount } from "./workbench-session";

/** 只供不依赖默认projectId/matterTypeId的读取者；不冒充完整WorkbenchSession。 */
export interface WorkbenchIdentitySession {
  loginEmail: string;
  selectedUserId: null;
  webSessionId: string;
  context: { userId: string; teamId: string };
  account: WorkbenchSessionAccount;
}

/** Route Handler可使用null处理401；页面入口由requireWorkbenchIdentity负责redirect。 */
export async function resolveWorkbenchIdentitySession(input: {
  getCookieValue?: (name: string) => string | undefined;
  resolveActiveWebSessionIdentity?: typeof resolveActiveWebSessionIdentity;
} = {}): Promise<WorkbenchIdentitySession | null> {
  const token = input.getCookieValue?.(WEB_SESSION_COOKIE)?.trim();
  if (!token) return null;
  const identity = await (input.resolveActiveWebSessionIdentity ?? resolveActiveWebSessionIdentity)({ token });
  if (!identity) return null;
  return {
    loginEmail: identity.email, selectedUserId: null, webSessionId: identity.webSessionId,
    context: { userId: identity.userId, teamId: identity.teamId }, account: identity.account,
  };
}
