import "server-only";
import prisma from "@/lib/db/prisma";
import { digest } from "@/lib/crypto";
import { CONNECT_ACCOUNT_HEADER, isConnectToken } from "@/lib/connect/protocol";
import { admitRequest, allowServing } from "@/lib/gateway/access/gate";
import { shareKeyPrincipal } from "@/lib/gateway/access/principal";
import { GateError } from "@/lib/gateway/errors";
import { bearerToken } from "@/lib/http/api";
import type { ConnectShareAuth } from "@/types/connect";
import type { Principal } from "@/types/gateway";

const SHARE_TTL_MS = 5_000;
const MAX_CACHED_SHARES = 500;

const shares = new Map<string, { at: number; share: ConnectShareAuth }>();

export function forgetConnectShares(): void {
  shares.clear();
}

async function shareByToken(token: string, now = Date.now()): Promise<ConnectShareAuth | null> {
  if (!isConnectToken(token)) return null;
  const hash = digest(token);
  const cached = shares.get(hash);
  if (cached && now - cached.at < SHARE_TTL_MS) return cached.share;
  const row = await prisma.connectShare.findUnique({
    where: { secretHash: hash },
    select: {
      id: true,
      label: true,
      keyId: true,
      enabled: true,
      usageCeiling: true,
      confirmedAt: true,
      accounts: { select: { providerId: true } },
    },
  });
  if (!row) {
    shares.delete(hash);
    return null;
  }
  const share: ConnectShareAuth = {
    id: row.id,
    label: row.label,
    keyId: row.keyId,
    enabled: row.enabled,
    usageCeiling: row.usageCeiling,
    accountIds: row.accounts.map((account) => account.providerId),
    confirmed: row.confirmedAt !== null,
  };
  if (shares.size >= MAX_CACHED_SHARES) shares.clear();
  shares.set(hash, { at: now, share });
  return share;
}

async function confirmShare(share: ConnectShareAuth, token: string): Promise<void> {
  if (share.confirmed) return;
  await prisma.connectShare.updateMany({
    where: { id: share.id, secretHash: digest(token), confirmedAt: null },
    data: { confirmedAt: new Date() },
  });
  share.confirmed = true;
}

export async function authenticateConnect(req: Request): Promise<{ share: ConnectShareAuth; principal: Principal }> {
  allowServing();
  const token = bearerToken(req);
  const share = await shareByToken(token);
  if (!share) throw new GateError(401, "invalid_api_key", "invalid connect token");
  const principal = await shareKeyPrincipal(share.keyId);
  if (!principal) throw new GateError(401, "invalid_api_key", "this connect share is not active");
  await confirmShare(share, token);
  return { share, principal };
}

export async function gateConnectRequest(req: Request): Promise<Principal> {
  const { share, principal } = await authenticateConnect(req);
  if (!share.enabled) throw new GateError(403, "key_paused", "this connect share is paused by its owner");
  const accountId = req.headers.get(CONNECT_ACCOUNT_HEADER)?.trim() ?? "";
  if (!accountId || !share.accountIds.includes(accountId)) {
    throw new GateError(403, "account_not_assigned", "this account is not shared with the calling hub");
  }
  const connect = { shareId: share.id, accountId, usageCeiling: share.usageCeiling };
  return admitRequest(req, { ...principal, connect }, "subscription");
}
