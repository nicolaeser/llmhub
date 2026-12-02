import "server-only";
import prisma from "@/lib/db/prisma";
import { requireConsoleUser } from "@/lib/oauth/actor";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { keyScope } from "@/lib/auth/scope";
import { oauthIssuer } from "@/lib/oauth/issuer";
import { parseResource } from "@/lib/oauth/resource";
import { revokeGrant } from "@/lib/oauth/token";
import { oauthGrantIdSchema } from "@/schemas/oauth";
import type { Prisma } from "@/generated/prisma/client";
import type { AuthenticatedSession } from "@/types/auth";
import type { OAuthGrantList, OAuthGrantView } from "@/types/oauth";

const grantSelect = {
  id: true,
  userId: true,
  resource: true,
  createdAt: true,
  lastUsedAt: true,
  expiresAt: true,
  client: { select: { id: true, name: true, source: true } },
  user: { select: { username: true } },
  key: {
    select: {
      memberId: true,
      projectId: true,
      member: { select: { name: true } },
      project: { select: { alias: true } },
      org: { select: { alias: true } },
      mcp: { select: { serverId: true, access: true, server: { select: { name: true } } } },
      knowledgeStoreIds: true,
    },
  },
} satisfies Prisma.OAuthGrantSelect;

type GrantRow = Prisma.OAuthGrantGetPayload<{ select: typeof grantSelect }>;

function managesOthers(session: AuthenticatedSession): boolean {
  return hasPerm(session.permissions, PERMISSIONS.KEYS_MANAGE);
}

function visibleGrants(session: AuthenticatedSession): Prisma.OAuthGrantWhereInput {
  const own: Prisma.OAuthGrantWhereInput = { userId: session.user.id };
  return managesOthers(session) ? { OR: [own, { key: keyScope(session) }] } : own;
}

function viewOf(row: GrantRow, session: AuthenticatedSession, issuer: string, stores: ReadonlyMap<string, string>): OAuthGrantView {
  const key = row.key;
  const targetKind = key.memberId ? "member" : key.projectId ? "project" : "self";
  return {
    id: row.id,
    clientName: row.client.name,
    clientId: row.client.id,
    clientVerified: row.client.source === "metadata",
    userName: row.user.username,
    own: row.userId === session.user.id,
    targetKind,
    targetName: key.member?.name ?? key.project?.alias ?? row.user.username,
    company: key.org?.alias ?? "",
    endpoint: parseResource(row.resource, issuer)?.scope ?? null,
    servers: key.mcp.map((rule) => ({ id: rule.serverId, name: rule.server.name, access: rule.access })),
    knowledgeBases: key.knowledgeStoreIds.map((id) => ({ id, name: stores.get(id) ?? "" })),
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? "",
    expiresAt: row.expiresAt.toISOString(),
  };
}

async function listFor(session: AuthenticatedSession): Promise<OAuthGrantList> {
  const rows = await prisma.oAuthGrant.findMany({
    where: { ...visibleGrants(session), expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
    take: 500,
    select: grantSelect,
  });
  const issuer = oauthIssuer();
  const storeIds = [...new Set(rows.flatMap((row) => row.key.knowledgeStoreIds))];
  const stores = storeIds.length
    ? await prisma.vectorStore.findMany({ where: { id: { in: storeIds } }, select: { id: true, name: true } })
    : [];
  const names = new Map(stores.map((store) => [store.id, store.name || store.id]));
  return { grants: rows.map((row) => viewOf(row, session, issuer, names)), canManageOthers: managesOthers(session) };
}

export async function loadConnectedApps(): Promise<OAuthGrantList> {
  return listFor(await requireConsoleUser());
}

export async function revokeConnectedApp(rawId: unknown): Promise<OAuthGrantList> {
  const session = await requireConsoleUser();
  const parsed = oauthGrantIdSchema.safeParse(rawId);
  if (!parsed.success) throw new Error("VALIDATION");
  const grant = await prisma.oAuthGrant.findFirst({
    where: { id: parsed.data, ...visibleGrants(session) },
    select: { id: true },
  });
  if (!grant) throw new Error("OAUTH_GRANT_NOT_FOUND");
  await revokeGrant(grant.id, session.user.id, "console");
  return listFor(session);
}
