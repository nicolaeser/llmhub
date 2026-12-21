import "server-only";
import db from "@/lib/db/prisma";
import { requireConsoleUser } from "@/lib/oauth/actor";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { keyScope } from "@/lib/auth/scope";
import { oauthIssuer } from "@/lib/oauth/issuer";
import { parseResource } from "@/lib/oauth/resource";
import { revokeGrant } from "@/lib/oauth/token";
import { textList } from "@/lib/utils/lists";
import { oauthGrantIdSchema } from "@/schemas/oauth";
import type { AuthenticatedSession } from "@/types/auth";
import type { OAuthGrantList, OAuthGrantView } from "@/types/oauth";

function managesOthers(session: AuthenticatedSession): boolean {
  return hasPerm(session.permissions, PERMISSIONS.KEYS_MANAGE);
}

function visibleGrants(session: AuthenticatedSession) {
  const userId = session.user.id;
  if (!managesOthers(session)) return db.orm.public.OAuthGrant.where({ userId });
  const scope = keyScope(session);
  return db.orm.public.OAuthGrant.where((grant, { fns }) => fns.or(grant.userId.eq(userId), grant.key.some(scope)));
}

async function grantRows(session: AuthenticatedSession) {
  return visibleGrants(session)
    .where((grant) => grant.expiresAt.gt(new Date()))
    .orderBy((grant) => grant.createdAt.desc())
    .limit(500)
    .select("id", "userId", "resource", "createdAt", "lastUsedAt", "expiresAt")
    .include("client", (client) => client.select("id", "name", "source"))
    .include("user", (user) => user.select("username"))
    .include("key", (key) =>
      key
        .select("memberId", "projectId", "knowledgeStoreIds")
        .include("member", (member) => member.select("name"))
        .include("project", (project) => project.select("alias"))
        .include("org", (org) => org.select("alias"))
        .include("mcp", (rule) => rule.select("serverId", "access").include("server", (server) => server.select("name"))),
    )
    .all();
}

type GrantRow = Awaited<ReturnType<typeof grantRows>>[number];

function viewOf(row: GrantRow, session: AuthenticatedSession, issuer: string, stores: ReadonlyMap<string, string>): OAuthGrantView | null {
  const { key, client, user } = row;
  if (!key || !client || !user) return null;
  const targetKind = key.memberId ? "member" : key.projectId ? "project" : "self";
  return {
    id: row.id,
    clientName: client.name,
    clientId: client.id,
    clientVerified: client.source === "metadata",
    userName: user.username,
    own: row.userId === session.user.id,
    targetKind,
    targetName: key.member?.name ?? key.project?.alias ?? user.username,
    company: key.org?.alias ?? "",
    endpoint: parseResource(row.resource, issuer)?.scope ?? null,
    servers: key.mcp.map((rule) => ({ id: rule.serverId, name: rule.server?.name ?? "", access: rule.access })),
    knowledgeBases: textList(key.knowledgeStoreIds).map((id) => ({ id, name: stores.get(id) ?? "" })),
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? "",
    expiresAt: row.expiresAt.toISOString(),
  };
}

async function listFor(session: AuthenticatedSession): Promise<OAuthGrantList> {
  const rows = await grantRows(session);
  const issuer = oauthIssuer();
  const storeIds = [...new Set(rows.flatMap((row) => textList(row.key?.knowledgeStoreIds)))];
  const stores = storeIds.length
    ? await db.orm.public.VectorStore.where((store) => store.id.in(storeIds))
        .select("id", "name")
        .all()
    : [];
  const names = new Map(stores.map((store) => [store.id, store.name || store.id]));
  return {
    grants: rows.flatMap((row) => {
      const view = viewOf(row, session, issuer, names);
      return view ? [view] : [];
    }),
    canManageOthers: managesOthers(session),
  };
}

export async function loadConnectedApps(): Promise<OAuthGrantList> {
  return listFor(await requireConsoleUser());
}

export async function revokeConnectedApp(rawId: unknown): Promise<OAuthGrantList> {
  const session = await requireConsoleUser();
  const parsed = oauthGrantIdSchema.safeParse(rawId);
  if (!parsed.success) throw new Error("VALIDATION");
  const grant = await visibleGrants(session).where({ id: parsed.data }).select("id").first();
  if (!grant) throw new Error("OAUTH_GRANT_NOT_FOUND");
  await revokeGrant(grant.id, session.user.id, "console");
  return listFor(session);
}
