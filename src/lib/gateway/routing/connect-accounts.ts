import "server-only";
import prisma from "@/lib/db/prisma";
import { isSignInKind } from "@/lib/gateway/upstreams/provider-kinds";
import type { ConnectAccountRef } from "@/types/connect";
import type { ResolvedDeployment } from "@/types/routing";

export const CONNECT_ACCOUNTS_TTL_MS = 5_000;

type ConnectAccounts = ReadonlyMap<string, ConnectAccountRef>;

let cached: { at: number; accounts: ConnectAccounts } | null = null;
let loading: Promise<ConnectAccounts> | null = null;
let generation = 0;

async function load(now: number, startedIn: number): Promise<ConnectAccounts> {
  const rows = await prisma.connectAccount.findMany({
    select: { providerId: true, linkId: true, remoteId: true, status: true },
  });
  const accounts = new Map(
    rows.map((row) => [row.providerId, { linkId: row.linkId, remoteId: row.remoteId, status: row.status }]),
  );
  if (startedIn === generation) cached = { at: now, accounts };
  return accounts;
}

function connectAccounts(now: number): Promise<ConnectAccounts> {
  if (cached && now - cached.at < CONNECT_ACCOUNTS_TTL_MS) return Promise.resolve(cached.accounts);
  if (loading) return loading;
  const started: Promise<ConnectAccounts> = load(now, generation).finally(() => {
    if (loading === started) loading = null;
  });
  loading = started;
  return started;
}

function lacksOwnSignIn(dep: ResolvedDeployment): boolean {
  const provider = dep.provider;
  return Boolean(provider && isSignInKind(provider.kind) && !provider.login);
}

export async function attachConnectAccounts(deps: ResolvedDeployment[], now = Date.now()): Promise<void> {
  const mirrored = deps.filter(lacksOwnSignIn);
  if (!mirrored.length) return;
  const accounts = await connectAccounts(now);
  for (const dep of mirrored) {
    const provider = dep.provider;
    if (provider) dep.provider = { ...provider, connect: accounts.get(provider.id) ?? null };
  }
}

export function forgetConnectAccounts(): void {
  generation += 1;
  cached = null;
  loading = null;
}
