import "server-only";
import db from "@/lib/db/prisma";
import { connectBaseUrl, holdReason } from "@/lib/connect/protocol";
import { isSignInKind } from "@/lib/gateway/upstreams/provider-kinds";
import type { ConnectAccountRef } from "@/types/connect";
import type { ResolvedDeployment } from "@/types/routing";

export const CONNECT_ACCOUNTS_TTL_MS = 5_000;

type ConnectAccounts = ReadonlyMap<string, ConnectAccountRef>;

let cached: { at: number; accounts: ConnectAccounts } | null = null;
let loading: Promise<ConnectAccounts> | null = null;
let generation = 0;

async function load(now: number, startedIn: number): Promise<ConnectAccounts> {
  const [rows, links] = await Promise.all([
    db.orm.public.ConnectAccount.select("providerId", "linkId", "remoteId", "status").all(),
    db.orm.public.ConnectLink.select("id", "requireNoLogging", "hostLogsContent", "requireNoPii", "hostInspectsPii").all(),
  ]);
  const byId = new Map(links.map((link) => [link.id, link]));
  const accounts = new Map(
    rows.map((row) => {
      const link = byId.get(row.linkId);
      const requireNoLogging = link?.requireNoLogging ?? false;
      const requireNoPii = link?.requireNoPii ?? false;
      const reason = link ? holdReason(link) : "none";
      const held = reason !== "none";
      return [
        row.providerId,
        {
          linkId: row.linkId,
          remoteId: row.remoteId,
          status: row.status,
          requireNoLogging,
          requireNoPii,
          held,
          holdReason: reason,
        },
      ];
    }),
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

const CONNECT_PATH = connectBaseUrl("");

export function lacksOwnCredential(dep: Pick<ResolvedDeployment, "provider">): boolean {
  const provider = dep.provider;
  if (!provider) return false;
  if (isSignInKind(provider.kind)) return !provider.login;
  return !provider.apiKey && provider.baseUrl.replace(/\/+$/, "").endsWith(CONNECT_PATH);
}

export async function attachConnectAccounts(deps: ResolvedDeployment[], now = Date.now()): Promise<void> {
  const mirrored = deps.filter(lacksOwnCredential);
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
