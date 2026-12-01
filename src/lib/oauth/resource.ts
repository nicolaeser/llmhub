import "server-only";
import db from "@/lib/db/prisma";
import { digest } from "@/lib/crypto";
import { keyPrincipal } from "@/lib/gateway/access/principal";
import { GateError } from "@/lib/gateway/errors";
import { LAST_USED_STEP_MS, isAccessToken, resourceOf, scopesOf } from "@/lib/oauth/config";
import { grantHolderActive } from "@/lib/oauth/holder";
import { oauthSettings } from "@/lib/oauth/settings";
import type { Principal } from "@/types/gateway";
import type { OAuthResource } from "@/types/oauth";

const MAX_TOKEN_LENGTH = 256;

function invalidToken(message: string): GateError {
  return new GateError(401, "invalid_token", message);
}

async function touch(grantId: string, clientId: string, lastUsedAt: Date | null, now: Date): Promise<void> {
  if (lastUsedAt && now.getTime() - lastUsedAt.getTime() < LAST_USED_STEP_MS) return;
  const stale = new Date(now.getTime() - LAST_USED_STEP_MS);
  await db.orm.public.OAuthGrant.where({ id: grantId })
    .where((grant, { fns }) => fns.or(grant.lastUsedAt.isNull(), grant.lastUsedAt.lt(stale)))
    .updateAndCount({ lastUsedAt: now });
  await db.orm.public.OAuthClient.where({ id: clientId })
    .where((client, { fns }) => fns.or(client.lastUsedAt.isNull(), client.lastUsedAt.lt(stale)))
    .updateAndCount({ lastUsedAt: now });
}

export async function authenticateAccessToken(token: string, resource: OAuthResource, now = new Date()): Promise<Principal> {
  if (!isAccessToken(token) || token.length > MAX_TOKEN_LENGTH) throw invalidToken("invalid access token");
  const row = await db.orm.public.OAuthToken.where({ hash: digest(token), kind: "access" })
    .include("grant", (grant) =>
      grant
        .select("id", "clientId", "userId", "keyId", "resource", "scope", "lastUsedAt")
        .include("client", (client) => client.select("revokedAt")),
    )
    .first();
  const grant = row?.grant;
  if (!row || !grant || row.expiresAt <= now) throw invalidToken("the access token is invalid or expired");
  if (resourceOf(grant.resource) !== resource) throw invalidToken("the access token was issued for another resource");
  if (!grant.client || grant.client.revokedAt) throw invalidToken("the client was revoked");
  if (!(await oauthSettings()).enabled) throw invalidToken("OAuth sign-in is turned off on this hub");
  if (!(await grantHolderActive({ userId: grant.userId, keyId: grant.keyId }, db, now))) {
    throw invalidToken("the account or key behind this token is no longer active");
  }
  const principal = await keyPrincipal(grant.keyId);
  if (!principal) throw invalidToken("the key behind this token is no longer active");
  await touch(grant.id, grant.clientId, grant.lastUsedAt, now);
  return { ...principal, connectedApp: { clientId: grant.clientId, grantId: grant.id, scopes: scopesOf(grant.scope) } };
}
