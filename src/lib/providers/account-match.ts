import "server-only";

import db, { type Queryable } from "@/lib/db/prisma";
import { escapeLike } from "@/lib/db/like";
import { writeAudit } from "@/lib/audit";
import { scheduleCatalogTask } from "@/lib/gateway/catalog/catalog-tasks";
import { openTokens } from "@/lib/gateway/upstreams/credentials";
import { removeProviderConnection } from "@/lib/providers/provider-removal";
import type { SignInKind, SignInSession } from "@/types/providers";

const SUPERSEDED_BATCH = 50;

type StoredLogin = { id: string; accountId: string; active: boolean };

function storedAccountId(tokens: string, providerId: string): string {
  try {
    return openTokens(tokens, providerId).accountId;
  } catch {
    return "";
  }
}

function sameAccountId(left: string, right: string): boolean {
  return !left || !right || left === right;
}

export function sameSignInAccount(providerId: string, login: { account: string; tokens: string } | null, session: SignInSession): boolean {
  if (!login) return true;
  const stored = login.account.trim().toLowerCase();
  const fresh = session.account.trim().toLowerCase();
  if (stored && fresh && stored !== fresh) return false;
  return sameAccountId(storedAccountId(login.tokens, providerId), session.tokens.accountId);
}

export function preferredLogin(rows: StoredLogin[], accountId: string): StoredLogin | null {
  const exact = accountId ? rows.filter((row) => row.accountId === accountId) : [];
  const candidates = exact.length ? exact : rows.filter((row) => !accountId || !row.accountId);
  return candidates.find((row) => row.active) ?? candidates[0] ?? null;
}

export async function matchingConnection(kind: SignInKind, session: SignInSession, q: Queryable = db): Promise<string | null> {
  const account = session.account.trim();
  if (!account) return null;
  const rows = await q.orm.public.ProviderConnection.where({ kind })
    .where((provider) => provider.login.some((login) => login.account.ilike(escapeLike(account))))
    .select("id")
    .include("login", (login) => login.select("tokens", "status"))
    .orderBy((provider) => provider.createdAt.asc())
    .all();
  const stored = rows.map((row) => ({
    id: row.id,
    accountId: row.login ? storedAccountId(row.login.tokens, row.id) : "",
    active: row.login?.status === "active",
  }));
  return preferredLogin(stored, session.tokens.accountId)?.id ?? null;
}

async function moveShares(from: string, to: string): Promise<void> {
  const shares = await db.orm.public.ConnectShareAccount.where({ providerId: from }).select("shareId").all();
  if (!shares.length) return;
  await db.orm.public.ConnectShareAccount.createAndCount(
    shares.map((share) => ({ shareId: share.shareId, providerId: to })),
    { onConflict: "skip" },
  );
}

export async function pruneSupersededLogins(actor: string): Promise<string[]> {
  const expired = (
    await db.orm.public.ProviderLogin.where({ status: "expired" })
      .where((login) => login.account.neq(""))
      .select("providerId", "account", "tokens")
      .include("provider", (provider) => provider.select("kind"))
      .orderBy((login) => login.createdAt.asc())
      .limit(SUPERSEDED_BATCH)
      .all()
  ).flatMap(({ provider, ...row }) => (provider ? [{ ...row, kind: provider.kind }] : []));
  if (!expired.length) return [];
  const kinds = [...new Set(expired.map((row) => row.kind))];
  const active = (
    await db.orm.public.ProviderLogin.where({ status: "active" })
      .where((login, { fns }) =>
        fns.and(
          login.account.neq(""),
          login.provider.some((provider) => provider.kind.in(kinds)),
        ),
      )
      .select("providerId", "account", "tokens")
      .include("provider", (provider) => provider.select("kind"))
      .all()
  ).flatMap(({ provider, ...row }) => (provider ? [{ ...row, kind: provider.kind }] : []));
  const removed: string[] = [];
  for (const row of expired) {
    const account = row.account.trim().toLowerCase();
    const accountId = storedAccountId(row.tokens, row.providerId);
    const successor = active.find(
      (candidate) =>
        candidate.providerId !== row.providerId &&
        candidate.kind === row.kind &&
        candidate.account.trim().toLowerCase() === account &&
        sameAccountId(accountId, storedAccountId(candidate.tokens, candidate.providerId)),
    );
    if (!successor) continue;
    await moveShares(row.providerId, successor.providerId);
    const result = await removeProviderConnection(row.providerId).catch(() => null);
    if (!result) continue;
    removed.push(row.providerId);
    await writeAudit({
      actor,
      action: "provider.superseded",
      objectType: "provider",
      objectId: row.providerId,
      after: {
        name: result.row.name,
        kind: result.row.kind,
        signInAccount: row.account,
        supersededBy: successor.providerId,
        removedRoutes: result.routes,
        removedGroups: result.removedGroups,
      },
    });
  }
  if (removed.length) await scheduleCatalogTask({ task: "rebuild" });
  return removed;
}
