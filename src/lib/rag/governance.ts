import "server-only";

import db from "@/lib/db/prisma";
import { textList } from "@/lib/utils/lists";
import { writeAudit } from "@/lib/audit";
import { forgetKnowledgeAccess, knowledgeSettings } from "@/lib/rag/access";
import { companyStorageBytes, storageUsage } from "@/lib/rag/limits";
import { normalizeKnowledgeSettings, patchEnterprise } from "@/lib/settings/enterprise";
import type { AuthenticatedSession } from "@/types/auth";
import type {
  KnowledgeAccessView,
  KnowledgePolicyInput,
  KnowledgePolicyView,
  KnowledgeSettings,
} from "@/types/knowledge";

const MAX_COMPANIES = 1000;
const MAX_USERS = 5000;

export async function knowledgeAccessView(session: AuthenticatedSession): Promise<KnowledgeAccessView> {
  const [settings, companies, rows, users, usage] = await Promise.all([
    knowledgeSettings(true),
    db.orm.public.Organization.select("id", "alias")
      .orderBy((org) => org.alias.asc())
      .limit(MAX_COMPANIES)
      .all(),
    db.orm.public.KnowledgePolicy.limit(MAX_COMPANIES).all(),
    db.orm.public.User.where((user) => user.orgId.isNotNull())
      .where({ blocked: false })
      .select("id", "username", "orgId")
      .orderBy((user) => user.username.asc())
      .limit(MAX_USERS)
      .all(),
    storageUsage(session),
  ]);
  const policies = new Map(rows.map((row) => [row.orgId, row]));
  const used = await companyStorageBytes(companies.map((company) => company.id));
  return {
    settings,
    usage,
    users: users.map((user) => ({ id: user.id, name: user.username, orgId: user.orgId ?? "" })),
    policies: companies.map((company): KnowledgePolicyView => {
      const policy = policies.get(company.id);
      return {
        orgId: company.id,
        orgName: company.alias,
        enabled: policy ? policy.enabled : settings.access === "all",
        configured: Boolean(policy),
        storageLimitMb: policy?.storageLimitMb ?? null,
        userLimitMb: policy?.userLimitMb ?? null,
        restrictUsers: policy?.restrictUsers ?? false,
        userIds: textList(policy?.userIds),
        usedBytes: used.get(company.id) ?? 0,
      };
    }),
  };
}

export async function saveKnowledgeSettings(actor: string, input: KnowledgeSettings): Promise<KnowledgeSettings> {
  const before = await knowledgeSettings(true);
  const next = normalizeKnowledgeSettings(input);
  await patchEnterprise({ knowledge: next });
  forgetKnowledgeAccess();
  await writeAudit({
    actor,
    action: "settings.knowledge",
    objectType: "settings",
    objectId: "knowledge",
    before,
    after: next,
  });
  return next;
}

export async function saveKnowledgePolicy(actor: string, input: KnowledgePolicyInput): Promise<KnowledgePolicyView> {
  const org = await db.orm.public.Organization.where({ id: input.orgId }).select("id", "alias").first();
  if (!org) throw new Error("ORG_NOT_FOUND");
  const wanted = [...new Set(input.userIds)];
  const members = await db.orm.public.User.where({ orgId: org.id })
    .where((user) => user.id.in(wanted))
    .select("id")
    .all();
  const userIds = members.map((user) => user.id);
  if (input.restrictUsers && !userIds.length) throw new Error("USERS_REQUIRED");
  const data = {
    enabled: input.enabled,
    storageLimitMb: input.storageLimitMb,
    userLimitMb: input.userLimitMb,
    restrictUsers: input.restrictUsers,
    userIds: input.restrictUsers ? userIds : [],
  };
  const before = await db.orm.public.KnowledgePolicy.where({ orgId: org.id }).first();
  const row = await db.orm.public.KnowledgePolicy.upsert({
    conflictOn: { orgId: org.id },
    create: { orgId: org.id, ...data },
    update: data,
  });
  forgetKnowledgeAccess();
  await writeAudit({
    actor,
    action: "knowledge_policy.update",
    objectType: "organization",
    objectId: org.id,
    before: before
      ? {
          enabled: before.enabled,
          storageLimitMb: before.storageLimitMb,
          userLimitMb: before.userLimitMb,
          restrictUsers: before.restrictUsers,
          users: textList(before.userIds).length,
        }
      : null,
    after: { ...data, userIds: undefined, users: data.userIds.length },
  });
  const used = await companyStorageBytes([org.id]);
  return {
    orgId: org.id,
    orgName: org.alias,
    enabled: row.enabled,
    configured: true,
    storageLimitMb: row.storageLimitMb,
    userLimitMb: row.userLimitMb,
    restrictUsers: row.restrictUsers,
    userIds: textList(row.userIds),
    usedBytes: used.get(org.id) ?? 0,
  };
}
