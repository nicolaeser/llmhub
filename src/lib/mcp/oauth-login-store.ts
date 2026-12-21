import "server-only";
import db from "@/lib/db/prisma";
import { atomic } from "@/lib/db/sql";
import type { RowInput } from "@/lib/db/types";

export type LoginTarget =
  | { serverId: string; installationId?: undefined; credentialId?: undefined }
  | { serverId: string; installationId: string; credentialId?: undefined }
  | { serverId: string; credentialId: string; installationId?: undefined };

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

export function loginTargetKey(target: LoginTarget): string {
  if (target.credentialId) return `credential:${target.credentialId}`;
  if (target.installationId) return `installation:${target.installationId}`;
  return `server:${target.serverId}`;
}

export function loginLabel(target: LoginTarget): Record<string, string> {
  if (target.credentialId) return { serverId: target.serverId, credentialId: target.credentialId };
  if (target.installationId) return { serverId: target.serverId, installationId: target.installationId };
  return { serverId: target.serverId };
}

export async function readLogin(target: LoginTarget): Promise<StoredLogin | null> {
  if (target.credentialId) return db.orm.public.McpUserOAuthLogin.where({ credentialId: target.credentialId }).first();
  if (target.installationId) return db.orm.public.McpInstallationLogin.where({ installationId: target.installationId }).first();
  return db.orm.public.McpOAuthLogin.where({ serverId: target.serverId }).first();
}

export async function claimLogin(target: LoginTarget, version: number, now: Date, until: Date): Promise<boolean> {
  if (target.credentialId) {
    const claimed = await db.orm.public.McpUserOAuthLogin.where({ credentialId: target.credentialId, version, status: "active" })
      .where((login, { fns }) => fns.or(login.leaseUntil.isNull(), login.leaseUntil.lt(now)))
      .updateAndCount({ leaseUntil: until });
    return claimed === 1;
  }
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
  if (target.credentialId) {
    await db.orm.public.McpUserOAuthLogin.where({ credentialId: target.credentialId, version }).updateAndCount(data);
    return;
  }
  if (target.installationId) {
    await db.orm.public.McpInstallationLogin.where({ installationId: target.installationId, version }).updateAndCount(data);
    return;
  }
  await db.orm.public.McpOAuthLogin.where({ serverId: target.serverId, version }).updateAndCount(data);
}

export async function saveRefreshedLogin(target: LoginTarget, data: RefreshedLogin): Promise<boolean> {
  if (target.credentialId) {
    return (await atomic.increment(db, "McpUserOAuthLogin", { credentialId: target.credentialId }, { version: 1 }, data)) > 0;
  }
  if (target.installationId) {
    return (await atomic.increment(db, "McpInstallationLogin", { installationId: target.installationId }, { version: 1 }, data)) > 0;
  }
  return (await atomic.increment(db, "McpOAuthLogin", { serverId: target.serverId }, { version: 1 }, data)) > 0;
}

export async function storeLogin(
  target: LoginTarget,
  data: LoginData,
  extra: { connectedAt?: Date; connectedById?: string } = {},
): Promise<void> {
  if (target.credentialId) {
    const set = { ...data, ...(extra.connectedAt ? { connectedAt: extra.connectedAt } : {}) };
    await atomic.upsertIncrement(db, "McpUserOAuthLogin", {
      create: { credentialId: target.credentialId, ...set } as RowInput<"McpUserOAuthLogin">,
      conflictOn: { credentialId: target.credentialId },
      set,
      add: { version: 1 },
    });
    return;
  }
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
  if (target.credentialId) {
    await db.orm.public.McpUserOAuthLogin.where({ credentialId: target.credentialId }).updateAndCount({ needsScope });
    return;
  }
  if (target.installationId) {
    await db.orm.public.McpInstallationLogin.where({ installationId: target.installationId }).updateAndCount({ needsScope });
    return;
  }
  await db.orm.public.McpOAuthLogin.where({ serverId: target.serverId }).updateAndCount({ needsScope });
}

export async function removeLogin(target: LoginTarget): Promise<number> {
  if (target.credentialId) return db.orm.public.McpUserOAuthLogin.where({ credentialId: target.credentialId }).deleteAndCount();
  if (target.installationId) return db.orm.public.McpInstallationLogin.where({ installationId: target.installationId }).deleteAndCount();
  return db.orm.public.McpOAuthLogin.where({ serverId: target.serverId }).deleteAndCount();
}
