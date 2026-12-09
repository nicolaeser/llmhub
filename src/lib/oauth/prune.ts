import "server-only";
import db from "@/lib/db/prisma";
import { NEVER_USED_CLIENT_RETENTION_MS, UNUSED_CLIENT_RETENTION_MS, USED_CODE_RETENTION_MS } from "@/lib/oauth/constants";
import { revokeMcpAccessKey } from "@/lib/mcp/access-tokens";
import { revokeGrant } from "@/lib/oauth/token";

const DAY_MS = 24 * 60 * 60 * 1000;
const EXPIRED_GRANT_BATCH = 200;

export async function pruneOAuth(now = new Date()): Promise<number> {
  const at = now.getTime();
  const usedCodesBefore = new Date(at - USED_CODE_RETENTION_MS);
  const usedTokensBefore = new Date(at - DAY_MS);
  const [authorizations, tokens] = await Promise.all([
    db.orm.public.OAuthAuthorization.where((request) => request.expiresAt.lt(usedCodesBefore)).deleteAndCount(),
    db.orm.public.OAuthToken.where((token, { fns }) => fns.or(token.expiresAt.lt(now), token.usedAt.lt(usedTokensBefore))).deleteAndCount(),
  ]);
  const expired = await db.orm.public.OAuthGrant.where((grant) => grant.expiresAt.lt(now))
    .select("id")
    .limit(EXPIRED_GRANT_BATCH)
    .all();
  for (const grant of expired) await revokeGrant(grant.id, "oauth", "expired");
  const orphans = await db.orm.public.VirtualKey.where({ kind: "oauth" })
    .where((key, { fns }) => fns.and(key.oauthGrant.none(), key.createdAt.lt(usedCodesBefore)))
    .select("id")
    .limit(EXPIRED_GRANT_BATCH)
    .all();
  for (const key of orphans) await revokeMcpAccessKey(key.id, "oauth");
  const neverUsedBefore = new Date(at - NEVER_USED_CLIENT_RETENTION_MS);
  const unusedBefore = new Date(at - UNUSED_CLIENT_RETENTION_MS);
  const clients = await db.orm.public.OAuthClient.where((client, { fns }) =>
    fns.and(
      client.grants.none(),
      client.authorizations.none(),
      fns.or(fns.and(client.lastUsedAt.isNull(), client.createdAt.lt(neverUsedBefore)), client.lastUsedAt.lt(unusedBefore)),
    ),
  ).deleteAndCount();
  return authorizations + tokens + expired.length + orphans.length + clients;
}
