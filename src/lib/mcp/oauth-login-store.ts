import "server-only";
import db from "@/lib/db/prisma";
import { atomic } from "@/lib/db/sql";
import type { RowInput } from "@/lib/db/types";

export type LoginTarget = { serverId: string; installationId?: string };

export type StoredLogin = {
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
  resource: string;
  client: string;
  tokens: string;
  scope: string;
  needsScope: string;
  expiresAt: Date | null;
  status: string;
  version: number;
};

export type LoginData = {
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
  resource: string;
  client: string;
  tokens: string;
  scope: string;
  expiresAt: Date | null;
  status: string;
  leaseUntil: Date | null;
  needsScope: string;
};

export type RefreshedLogin = { tokens: string; scope: string; expiresAt: Date | null; leaseUntil: null };

export function loginLabel(target: LoginTarget): Record<string, string> {
  return target.installationId ? { serverId: target.serverId, installationId: target.installationId } : { serverId: target.serverId };
}

export async function readLogin(target: LoginTarget): Promise<StoredLogin | null> {
  if (target.installationId) return db.orm.public.McpInstallationLogin.where({ installationId: target.installationId }).first();
  return db.orm.public.McpOAuthLogin.where({ serverId: target.serverId }).first();
}

export async function claimLogin(target: LoginTarget, version: number, now: Date, until: Date): Promise<boolean> {
  if (target.installationId) {
    const claimed = await db.orm.public.McpInstallationLogin.where({ installationId: target.installationId, version, status: "active" })
      .where((login, { fns }) => fns.or(login.leaseUntil.isNull(), login.leaseUntil.lt(now)))
      .updateAndCount({ leaseUntil: until });
    return claimed === 1;
  }
  const claimed = await db.orm.public.McpOAuthLogin.where({ serverId: target.serverId, version, status: "active" })
    .where((login, { fns }) => fns.or(login.leaseUntil.isNull(), login.leaseUntil.lt(now)))
    .updateAndCount({ leaseUntil: until });
  return claimed === 1;
}

export async function releaseLogin(target: LoginTarget, version: number, expired: boolean): Promise<void> {
  const data = { leaseUntil: null, ...(expired ? { status: "expired" } : {}) };
  if (target.installationId) {
    await db.orm.public.McpInstallationLogin.where({ installationId: target.installationId, version }).updateAndCount(data);
    return;
  }
  await db.orm.public.McpOAuthLogin.where({ serverId: target.serverId, version }).updateAndCount(data);
}

export async function saveRefreshedLogin(target: LoginTarget, data: RefreshedLogin): Promise<boolean> {
  if (target.installationId) {
    return (await atomic.increment(db, "McpInstallationLogin", { installationId: target.installationId }, { version: 1 }, data)) > 0;
  }
  return (await atomic.increment(db, "McpOAuthLogin", { serverId: target.serverId }, { version: 1 }, data)) > 0;
}

export async function storeLogin(target: LoginTarget, data: LoginData, extra: { connectedAt?: Date; connectedById?: string } = {}): Promise<void> {
  if (target.installationId) {
    const set = { ...data, ...extra };
    await atomic.upsertIncrement(db, "McpInstallationLogin", {
      create: { installationId: target.installationId, ...set } as RowInput<"McpInstallationLogin">,
      conflictOn: { installationId: target.installationId },
      set,
      add: { version: 1 },
    });
    return;
  }
  const set = { ...data, ...(extra.connectedAt ? { connectedAt: extra.connectedAt } : {}) };
  await atomic.upsertIncrement(db, "McpOAuthLogin", {
    create: { serverId: target.serverId, ...set } as RowInput<"McpOAuthLogin">,
    conflictOn: { serverId: target.serverId },
    set,
    add: { version: 1 },
  });
}

export async function markNeedsScope(target: LoginTarget, needsScope: string): Promise<void> {
  if (target.installationId) {
    await db.orm.public.McpInstallationLogin.where({ installationId: target.installationId }).updateAndCount({ needsScope });
    return;
  }
  await db.orm.public.McpOAuthLogin.where({ serverId: target.serverId }).updateAndCount({ needsScope });
}

export async function removeLogin(target: LoginTarget): Promise<number> {
  if (target.installationId) return db.orm.public.McpInstallationLogin.where({ installationId: target.installationId }).deleteAndCount();
  return db.orm.public.McpOAuthLogin.where({ serverId: target.serverId }).deleteAndCount();
}
