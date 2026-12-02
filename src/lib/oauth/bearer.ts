import "server-only";
import db from "@/lib/db/prisma";
import { GateError } from "@/lib/gateway/errors";
import { GRANT_TOUCH_INTERVAL_MS } from "@/lib/oauth/constants";
import { oauthIssuer } from "@/lib/oauth/issuer";
import { audienceCovers } from "@/lib/oauth/resource";
import { isAccessToken, tokenHash } from "@/lib/oauth/tokens";

function refused(message: string): GateError {
  return new GateError(401, "invalid_api_key", message);
}

export async function oauthBearerKey(token: string, pathname: string): Promise<string> {
  if (!isAccessToken(token)) throw refused("OAuth refresh tokens cannot be used as bearer tokens");
  const row = await db.orm.public.OAuthToken.where({ hash: tokenHash(token) })
    .select("kind", "expiresAt")
    .include("grant", (grant) => grant.select("id", "keyId", "resource", "expiresAt", "lastUsedAt"))
    .first();
  const now = new Date();
  if (!row?.grant || row.kind !== "access") throw refused("invalid access token");
  const grant = row.grant;
  if (row.expiresAt <= now || grant.expiresAt <= now) throw refused("access token expired");
  if (!audienceCovers(grant.resource, oauthIssuer(), pathname)) {
    throw refused("this access token was issued for another MCP endpoint");
  }
  if (!grant.lastUsedAt || now.getTime() - grant.lastUsedAt.getTime() > GRANT_TOUCH_INTERVAL_MS) {
    void db.orm.public.OAuthGrant.where({ id: grant.id })
      .updateAndCount({ lastUsedAt: now })
      .catch(() => undefined);
  }
  return grant.keyId;
}
