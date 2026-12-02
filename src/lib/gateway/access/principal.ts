import "server-only";
import prisma from "@/lib/db/prisma";
import { digest } from "@/lib/crypto";
import { isConnectToken } from "@/lib/connect/protocol";
import { oauthBearerKey } from "@/lib/oauth/bearer";
import { isOAuthToken } from "@/lib/oauth/tokens";
import { toKeyView } from "@/lib/keys/view";
import { effectivePermissions, hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { isTryBearer, verifyTryBearer } from "@/lib/gateway/access/try-bearer";
import { modelAccess, templateRuleSelect } from "@/lib/gateway/access/model-access";
import { dataRuleOf, templateRulesOf } from "@/lib/gateway/access/model-policy";
import { GateError } from "@/lib/gateway/errors";
import { isManagementKey } from "@/lib/management/scope";
import { placePause, resolveKeyTenancy } from "@/lib/gateway/access/key-tenancy";
import { longestPause } from "@/lib/keys/pause";
import type { Principal } from "@/types/gateway";
import type { VirtualKeyView } from "@/types/keys";
import type { PublicPool } from "@/types/routing";

export function sessionPrincipal(user: { id: string; orgId: string | null }): Principal {
  return {
    actor: user.id,
    teamId: "",
    orgId: user.orgId ?? "",
    userId: user.id,
    memberId: "",
    models: [],
    routeLimits: {},
  };
}

const keyInclude = {
  templates: { select: { templateId: true, template: { select: templateRuleSelect } } },
} as const;

type KeyRow = Omit<Parameters<typeof toKeyView>[0], "templates"> & {
  templates: { templateId: string; template: Parameters<typeof templateRulesOf>[0] }[];
};

async function principalFromKey(row: KeyRow): Promise<Principal | null> {
  const now = new Date();
  const { tenancy, active, pause } = await resolveKeyTenancy(row, now);
  if (!active) return null;
  const key: VirtualKeyView = toKeyView(row);
  const templates = row.templates.map((link) => templateRulesOf(link.template));
  const [access, place] = await Promise.all([modelAccess(key.models, templates), placePause(tenancy, now)]);
  const scopePause = longestPause([pause, place]);
  return {
    actor: row.prefix,
    key,
    ...(scopePause ? { scopePause } : {}),
    teamId: tenancy.teamId,
    orgId: tenancy.orgId,
    userId: tenancy.userId,
    memberId: tenancy.memberId,
    models: access.models,
    routeLimits: access.limits,
    dataRules: templates.some((rules) => dataRuleOf(rules) !== null),
  };
}

export async function shareKeyPrincipal(keyId: string): Promise<Principal | null> {
  const row: KeyRow | null = await prisma.virtualKey.findUnique({ where: { id: keyId }, include: keyInclude });
  if (!row || row.blocked || (row.expiresAt && row.expiresAt < new Date())) return null;
  if (row.userId || row.projectId || row.memberId) return null;
  const key: VirtualKeyView = toKeyView(row);
  const templates = row.templates.map((link) => templateRulesOf(link.template));
  const access = await modelAccess(key.models, templates);
  return {
    actor: row.prefix,
    key,
    teamId: "",
    orgId: "",
    userId: "",
    memberId: "",
    models: access.models,
    routeLimits: access.limits,
    dataRules: templates.some((rules) => dataRuleOf(rules) !== null),
  };
}

export async function keyPrincipal(keyId: string): Promise<Principal | null> {
  const row = await prisma.virtualKey.findUnique({
    where: { id: keyId },
    include: keyInclude,
  });
  if (!row || row.blocked || (row.expiresAt && row.expiresAt < new Date())) return null;
  return principalFromKey(row);
}

export async function authenticateBearer(token: string, pool: PublicPool = "api", path = ""): Promise<Principal> {
  if (!token) throw new GateError(401, "invalid_api_key", "missing bearer token");
  if (isManagementKey(token)) {
    throw new GateError(401, "invalid_api_key", "management keys only work on /api");
  }
  if (isConnectToken(token)) {
    throw new GateError(401, "invalid_api_key", "connect tokens only work between LLM Hub instances");
  }

  if (isOAuthToken(token)) {
    if (pool !== "api") throw new GateError(401, "invalid_api_key", "OAuth access tokens only work on the MCP endpoints");
    const principal = await keyPrincipal(await oauthBearerKey(token, path));
    if (!principal) throw new GateError(401, "invalid_api_key", "access token is no longer valid");
    return principal;
  }

  if (isTryBearer(token)) {
    const parsed = verifyTryBearer(token);
    if (!parsed) throw new GateError(401, "invalid_api_key", "invalid api key");
    const user = await prisma.user.findUnique({
      where: { id: parsed.userId },
      include: { role: { select: { permissions: true } } },
    });
    if (!user || user.blocked || user.credentialsSuspendedAt) {
      throw new GateError(401, "invalid_api_key", "invalid api key");
    }
    const permissions = effectivePermissions({
      isOwner: user.isOwner,
      rolePermissions: user.role?.permissions ?? [],
      orgId: user.orgId,
    });
    if (!hasPerm(permissions, PERMISSIONS.PLAYGROUND_USE)) {
      throw new GateError(403, "permission_denied", "playground access is not allowed for this user");
    }
    if (pool === "subscription" && !hasPerm(permissions, PERMISSIONS.PROVIDERS_READ)) {
      throw new GateError(403, "permission_denied", "subscription accounts need an API key for this user");
    }
    return sessionPrincipal(user);
  }

  const hash = digest(token);
  const row = await prisma.virtualKey.findFirst({
    where: {
      OR: [
        { hash },
        { prevHash: hash, prevHashUntil: { gt: new Date() } },
      ],
    },
    include: keyInclude,
  });
  if (row && !row.blocked && (!row.expiresAt || row.expiresAt >= new Date())) {
    const principal = await principalFromKey(row);
    if (principal) return principal;
    throw new GateError(401, "invalid_api_key", "api key owner is not active");
  }

  throw new GateError(401, "invalid_api_key", "invalid api key");
}
