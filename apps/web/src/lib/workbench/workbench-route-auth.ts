import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import {
  buildWorkbenchLoginHref,
  isWorkbenchSessionAuthenticated,
} from "./workbench-auth-guard";
import { getWorkbenchAccountSettings } from "./workbench-settings";
import {
  hasWorkbenchAuthenticationCookie,
  resolveWorkbenchSession,
  resolveWorkbenchIdentitySession,
} from "./workbench-session";

/** 轻量页面入口；需要默认项目/事项的调用者仍使用requireWorkbenchSession。 */
export async function requireWorkbenchIdentity(requestedPath: string) {
  const cookieStore = await cookies();
  const getCookieValue = (name: string) => cookieStore.get(name)?.value;
  if (!hasWorkbenchAuthenticationCookie(getCookieValue)) redirect(buildWorkbenchLoginHref(requestedPath));
  const session = await resolveWorkbenchIdentitySession({ getCookieValue });
  if (!session) redirect(buildWorkbenchLoginHref(requestedPath));
  return { session, cookieStore };
}

export async function requireWorkbenchSession(requestedPath: string) {
  const cookieStore = await cookies();
  const getCookieValue = (name: string) => cookieStore.get(name)?.value;

  if (!hasWorkbenchAuthenticationCookie(getCookieValue)) {
    redirect(buildWorkbenchLoginHref(requestedPath));
  }

  const session = await resolveWorkbenchSession({ getCookieValue });

  if (!isWorkbenchSessionAuthenticated(session)) {
    redirect(buildWorkbenchLoginHref(requestedPath));
  }

  const account = await getWorkbenchAccountSettings({
    userId: session.context.userId,
  });

  return {
    session: {
      ...session,
      account,
    },
    cookieStore,
  };
}
