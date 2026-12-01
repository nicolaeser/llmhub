import "server-only";
import db from "@/lib/db/prisma";

const DAY_MS = 24 * 60 * 60 * 1000;
const UNUSED_CLIENT_TTL_MS = 30 * DAY_MS;

export async function purgeOAuthRecords(now = new Date()): Promise<number> {
  const unusedBefore = new Date(now.getTime() - UNUSED_CLIENT_TTL_MS);
  const requests = await db.orm.public.OAuthAuthorization.where((request) => request.expiresAt.lt(now)).deleteAndCount();
  const tokens = await db.orm.public.OAuthToken.where((token) => token.expiresAt.lt(now)).deleteAndCount();
  const clients = await db.orm.public.OAuthClient.where({ revokedAt: null })
    .where((client, { fns }) =>
      fns.and(
        client.createdAt.lt(unusedBefore),
        fns.or(client.lastUsedAt.isNull(), client.lastUsedAt.lt(unusedBefore)),
        client.grants.none(),
        client.authorizations.none(),
      ),
    )
    .deleteAndCount();
  const grants = await db.orm.public.OAuthGrant.where((grant) => grant.tokens.none()).deleteAndCount();
  return requests + tokens + clients + grants;
}
