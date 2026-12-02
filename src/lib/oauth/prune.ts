import "server-only";
import prisma from "@/lib/db/prisma";
import { NEVER_USED_CLIENT_RETENTION_MS, UNUSED_CLIENT_RETENTION_MS, USED_CODE_RETENTION_MS } from "@/lib/oauth/constants";
import { revokeMcpAccessKey } from "@/lib/mcp/access-tokens";
import { revokeGrant } from "@/lib/oauth/token";

const DAY_MS = 24 * 60 * 60 * 1000;
const EXPIRED_GRANT_BATCH = 200;

export async function pruneOAuth(now = new Date()): Promise<number> {
  const at = now.getTime();
  const [authorizations, tokens] = await Promise.all([
    prisma.oAuthAuthorization.deleteMany({ where: { expiresAt: { lt: new Date(at - USED_CODE_RETENTION_MS) } } }),
    prisma.oAuthToken.deleteMany({
      where: { OR: [{ expiresAt: { lt: now } }, { usedAt: { lt: new Date(at - DAY_MS) } }] },
    }),
  ]);
  const expired = await prisma.oAuthGrant.findMany({
    where: { expiresAt: { lt: now } },
    select: { id: true },
    take: EXPIRED_GRANT_BATCH,
  });
  for (const grant of expired) await revokeGrant(grant.id, "oauth", "expired");
  const orphans = await prisma.virtualKey.findMany({
    where: { kind: "oauth", oauthGrant: { is: null }, createdAt: { lt: new Date(at - USED_CODE_RETENTION_MS) } },
    select: { id: true },
    take: EXPIRED_GRANT_BATCH,
  });
  for (const key of orphans) await revokeMcpAccessKey(key.id, "oauth");
  const clients = await prisma.oAuthClient.deleteMany({
    where: {
      grants: { none: {} },
      authorizations: { none: {} },
      OR: [
        { lastUsedAt: null, createdAt: { lt: new Date(at - NEVER_USED_CLIENT_RETENTION_MS) } },
        { lastUsedAt: { lt: new Date(at - UNUSED_CLIENT_RETENTION_MS) } },
      ],
    },
  });
  return authorizations.count + tokens.count + expired.length + orphans.length + clients.count;
}
