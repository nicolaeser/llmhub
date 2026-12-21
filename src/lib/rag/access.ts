import "server-only";

import db from "@/lib/db/prisma";
import { textList } from "@/lib/utils/lists";
import { requirePermission } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { choosesWorkspace, companyOf } from "@/lib/auth/scope";
import { GateError } from "@/lib/gateway/errors";
import { getEnterprise, normalizeKnowledgeSettings } from "@/lib/settings/enterprise";
import type { AuthenticatedSession } from "@/types/auth";
import type { KnowledgeAccessState, KnowledgeLevel, KnowledgeSession, KnowledgeSettings } from "@/types/knowledge";

const CACHE_MS = 5_000;
const CACHE_KEY = Symbol.for("llmhub.rag.access");

export type CompanyKnowledgePolicy = {
  enabled: boolean;
  storageLimitMb: number | null;
  userLimitMb: number | null;
  restrictUsers: boolean;
  userIds: string[];
};

type CompanyAccess = { settings: KnowledgeSettings; policy: CompanyKnowledgePolicy | null };

type AccessCache = {
  settings: { at: number; value: KnowledgeSettings } | null;
  companies: Map<string, { at: number; value: CompanyKnowledgePolicy | null }>;
};

function accessCache(): AccessCache {
  const g = globalThis as unknown as Record<symbol, AccessCache>;
  g[CACHE_KEY] ??= { settings: null, companies: new Map() };
  return g[CACHE_KEY];
}

export function forgetKnowledgeAccess(): void {
  const cache = accessCache();
  cache.settings = null;
  cache.companies.clear();
}

export async function knowledgeSettings(fresh = false): Promise<KnowledgeSettings> {
  const cache = accessCache();
  const now = Date.now();
  if (!fresh && cache.settings && now - cache.settings.at < CACHE_MS) return cache.settings.value;
  const value = normalizeKnowledgeSettings((await getEnterprise()).knowledge);
  cache.settings = { at: now, value };
  return value;
}

export async function companyPolicy(orgId: string, fresh = false): Promise<CompanyKnowledgePolicy | null> {
  const cache = accessCache();
  const now = Date.now();
  const hit = cache.companies.get(orgId);
  if (!fresh && hit && now - hit.at < CACHE_MS) return hit.value;
  const found = await db.orm.public.KnowledgePolicy.where({ orgId })
    .select("enabled", "storageLimitMb", "userLimitMb", "restrictUsers", "userIds")
    .first();
  const row = found ? { ...found, userIds: textList(found.userIds) } : null;
  cache.companies.set(orgId, { at: now, value: row });
  return row;
}

export function companyEnabled(settings: KnowledgeSettings, policy: Pick<CompanyKnowledgePolicy, "enabled"> | null): boolean {
  if (policy) return policy.enabled;
  return settings.access === "all";
}

export function userAllowed(policy: Pick<CompanyKnowledgePolicy, "restrictUsers" | "userIds"> | null, userId: string): boolean {
  if (!policy?.restrictUsers) return true;
  return policy.userIds.includes(userId);
}

async function companyAccess(orgId: string): Promise<CompanyAccess> {
  const [settings, policy] = await Promise.all([knowledgeSettings(), companyPolicy(orgId)]);
  return { settings, policy };
}

export function canGovernKnowledge(session: AuthenticatedSession): boolean {
  return (
    !companyOf(session) &&
    hasPerm(session.permissions, PERMISSIONS.KNOWLEDGE_MANAGE) &&
    hasPerm(session.permissions, PERMISSIONS.SETTINGS_MANAGE)
  );
}

export async function sessionKnowledgeAccess(session: AuthenticatedSession): Promise<KnowledgeAccessState> {
  const canGovern = canGovernKnowledge(session);
  const company = companyOf(session);
  if (choosesWorkspace(session) || !company) return { enabled: true, canGovern };
  const { settings, policy } = await companyAccess(company);
  return { enabled: companyEnabled(settings, policy) && userAllowed(policy, session.user.id), canGovern };
}

export async function requireKnowledge(level: KnowledgeLevel): Promise<KnowledgeSession> {
  const session = await requirePermission(level === "manage" ? PERMISSIONS.KNOWLEDGE_MANAGE : PERMISSIONS.KNOWLEDGE_READ);
  if (!(await sessionKnowledgeAccess(session)).enabled) throw new Error("KNOWLEDGE_DISABLED");
  return session;
}

export async function requireKnowledgeGovernance(): Promise<KnowledgeSession> {
  const session = await requireKnowledge("manage");
  if (!canGovernKnowledge(session)) throw new Error("FORBIDDEN");
  return session;
}

export async function assertKnowledgeEnabled(orgId: string | null): Promise<void> {
  if (!orgId) return;
  const { settings, policy } = await companyAccess(orgId);
  if (companyEnabled(settings, policy)) return;
  throw new GateError(403, "permission_denied", "knowledge bases are not enabled for this company; ask an administrator to enable them");
}
