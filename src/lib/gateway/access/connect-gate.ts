import "server-only";
import db from "@/lib/db/prisma";
import { digest } from "@/lib/crypto";
import { asksNoLogging, asksNoPii, CONNECT_ACCOUNT_HEADER, isConnectToken } from "@/lib/connect/protocol";
import { inspectsPii, storesContent } from "@/lib/connect/share-state";
import { admitRequest, allowServing } from "@/lib/gateway/access/gate";
import { shareKeyPrincipal } from "@/lib/gateway/access/principal";
import { GateError } from "@/lib/gateway/errors";
import { isSignInKind } from "@/lib/gateway/upstreams/provider-kinds";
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
  const row = await db.orm.public.ConnectShare.select("id", "label", "keyId", "enabled", "usageCeiling", "allowApi", "confirmedAt")
    .include("accounts", (accounts) =>
      accounts.select("providerId").include("provider", (provider) => provider.select("kind", "internal")),
    )
    .where({ secretHash: hash })
    .first();
  if (!row) {
    shares.delete(hash);
    return null;
  }
  const apiAccountIds = row.allowApi
    ? row.accounts.flatMap((account) =>
        account.provider && !isSignInKind(account.provider.kind) && !account.provider.internal ? [account.providerId] : [],
      )
    : [];
  const share: ConnectShareAuth = {
    id: row.id,
    label: row.label,
    keyId: row.keyId,
    enabled: row.enabled,
    usageCeiling: row.usageCeiling,
    accountIds: row.accounts.flatMap((account) =>
      account.provider && isSignInKind(account.provider.kind) ? [account.providerId] : [],
    ).concat(apiAccountIds),
    apiAccountIds,
    confirmed: row.confirmedAt !== null,
  };
  if (shares.size >= MAX_CACHED_SHARES) shares.clear();
  shares.set(hash, { at: now, share });
  return share;
}

async function confirmShare(share: ConnectShareAuth, token: string): Promise<void> {
  if (share.confirmed) return;
  await db.orm.public.ConnectShare.where({ id: share.id, secretHash: digest(token), confirmedAt: null }).updateAndCount({
    confirmedAt: new Date(),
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
  if (asksNoLogging(req.headers) && (await storesContent(principal))) {
    throw new GateError(
      403,
      "content_logged",
      "this hub stores the prompts and answers of this share, and the calling hub only uses shares that are not logged",
    );
  }
  if (asksNoPii(req.headers) && (await inspectsPii(principal))) {
    throw new GateError(
      403,
      "pii_inspected",
      "this hub runs PII inspection on this share, and the calling hub only uses shares without PII inspection",
    );
  }
  const pool = share.apiAccountIds.includes(accountId) ? "api" : "subscription";
  if (pool === "api" && !((principal.key?.max_budget ?? 0) > 0)) {
    throw new GateError(403, "account_not_assigned", "this hub shares API providers only while the share has a budget");
  }
  const connect = { shareId: share.id, accountId, usageCeiling: share.usageCeiling, pool } as const;
  return admitRequest(req, { ...principal, connect }, pool);
}
