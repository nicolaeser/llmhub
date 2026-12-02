import "server-only";
import prisma from "@/lib/db/prisma";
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
  const row = await prisma.oAuthToken.findUnique({
    where: { hash: tokenHash(token) },
    select: {
      kind: true,
      expiresAt: true,
      grant: { select: { id: true, keyId: true, resource: true, expiresAt: true, lastUsedAt: true } },
    },
  });
  const now = new Date();
  if (!row || row.kind !== "access") throw refused("invalid access token");
  if (row.expiresAt <= now || row.grant.expiresAt <= now) throw refused("access token expired");
  if (!audienceCovers(row.grant.resource, oauthIssuer(), pathname)) {
    throw refused("this access token was issued for another MCP endpoint");
  }
  if (!row.grant.lastUsedAt || now.getTime() - row.grant.lastUsedAt.getTime() > GRANT_TOUCH_INTERVAL_MS) {
    void prisma.oAuthGrant.updateMany({ where: { id: row.grant.id }, data: { lastUsedAt: now } }).catch(() => undefined);
  }
  return row.grant.keyId;
}
