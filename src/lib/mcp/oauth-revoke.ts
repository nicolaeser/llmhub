import "server-only";
import db from "@/lib/db/prisma";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import { loginOf } from "@/lib/mcp/auth";
import { McpError } from "@/lib/mcp/errors";
import { REVOKE_TIMEOUT_MS, discoverRevocationEndpoint, revokeUpstreamToken } from "@/lib/mcp/oauth";
import { loginLabel, readLogin, removeLogin, type LoginTarget } from "@/lib/mcp/oauth-login-store";
import { guardedFetch } from "@/lib/mcp/transport";
import type { McpFetch, McpOAuthLoginState } from "@/types/mcp";

export type RevokeOutcome = "revoked" | "unsupported" | "failed" | "none";

function timed(fetch: McpFetch, timeoutMs: number): McpFetch {
  return (url, init) => {
    const limit = AbortSignal.timeout(timeoutMs);
    return fetch(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, limit]) : limit });
  };
}

export async function revokeLoginState(state: McpOAuthLoginState, fetch: McpFetch, timeoutMs = REVOKE_TIMEOUT_MS): Promise<RevokeOutcome> {
  const limited = timed(fetch, timeoutMs);
  const endpoint = state.revocationEndpoint || (await discoverRevocationEndpoint(limited, state.issuer).catch(() => ""));
  if (!endpoint) return "unsupported";
  const token = state.tokens.refresh
    ? { value: state.tokens.refresh, hint: "refresh_token" as const }
    : { value: state.tokens.access, hint: "access_token" as const };
  if (!token.value) return "none";
  return (await revokeUpstreamToken(limited, endpoint, state.client, token, timeoutMs)) ? "revoked" : "failed";
}

export async function revokeAndForget(target: LoginTarget, internal: boolean, fetch: McpFetch = guardedFetch(internal)): Promise<RevokeOutcome> {
  const row = await readLogin(target);
  if (!row) return "none";
  const state = loginOf(row, target);
  let outcome: RevokeOutcome = "none";
  if (state) {
    try {
      outcome = await revokeLoginState(state, fetch);
    } catch (err) {
      outcome = "failed";
      logger.warn("mcp.oauth_revoke_failed", {
        ...loginLabel(target),
        ...(err instanceof McpError ? { code: err.code } : errorFields(err)),
      });
    }
  }
  await removeLogin(target);
  logger.info("mcp.oauth_revoke", { ...loginLabel(target), outcome });
  return outcome;
}

export async function revokeServerLogins(serverId: string, internal: boolean, fetch?: McpFetch): Promise<void> {
  const installations = await db.orm.public.McpInstallation.where({ serverId })
    .where((installation) => installation.oauthLogin.some())
    .select("id")
    .all();
  await revokeAndForget({ serverId }, internal, fetch);
  for (const installation of installations) {
    await revokeAndForget({ serverId, installationId: installation.id }, internal, fetch);
  }
}
