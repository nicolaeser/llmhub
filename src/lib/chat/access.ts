import "server-only";
import { AuthError } from "@/lib/auth/errors";
import { requirePermission } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { companyOf } from "@/lib/auth/scope";
import { CHAT_AGENT, CHAT_ENDPOINT, CHAT_TITLE_AGENT } from "@/lib/chat/constants";
import { withTrace } from "@/lib/gateway/access/gate";
import { consolePrincipal } from "@/lib/gateway/access/principal";
import { runSession } from "@/lib/gateway/routing/account-affinity";
import type { AuthenticatedSession } from "@/types/auth";
import type { Principal } from "@/types/gateway";
import type { PublicPool } from "@/types/routing";

const DELEGATED_FACTORS: readonly AuthenticatedSession["secondFactor"][] = ["MANAGEMENT_KEY", "MCP_TOKEN", "EMBED_WIDGET"];

export async function requireChat(): Promise<AuthenticatedSession> {
  const session = await requirePermission(PERMISSIONS.CHAT_USE);
  if (DELEGATED_FACTORS.includes(session.secondFactor)) throw new AuthError("FORBIDDEN");
  return session;
}

export function chatRoutes(session: AuthenticatedSession): PublicPool[] {
  return !companyOf(session) && hasPerm(session.permissions, PERMISSIONS.PROVIDERS_READ) ? ["api", "subscription"] : ["api"];
}

export function chatPrincipal(
  session: AuthenticatedSession,
  conversationId: string,
  route: PublicPool,
  agent: typeof CHAT_AGENT | typeof CHAT_TITLE_AGENT = CHAT_AGENT,
): Principal {
  if (!chatRoutes(session).includes(route)) throw new AuthError("FORBIDDEN");
  const principal = withTrace(consolePrincipal(session), CHAT_ENDPOINT);
  if (route === "subscription" && principal.trace) {
    principal.trace.accountSession = runSession({ prompt_cache_key: `${CHAT_AGENT}:${conversationId}` });
  }
  return { ...principal, pool: route, client: { session: conversationId, agent } };
}
