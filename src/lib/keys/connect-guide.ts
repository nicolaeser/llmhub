import "server-only";

import prisma from "@/lib/db/prisma";
import { requirePermission } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { listedIn } from "@/lib/gateway/routing/route-pool";
import { companyOf, keyScope } from "@/lib/auth/scope";
import { enabledModelChoices } from "@/lib/models/aliases";
import { sessionKnowledgeAccess } from "@/lib/rag/access";
import type { AuthenticatedSession } from "@/types/auth";
import type { ConnectGuideData, ConnectKnowledgeBase } from "@/types/api-ref";

const MAX_GUIDE_KNOWLEDGE_BASES = 200;

async function guideKnowledgeBases(session: AuthenticatedSession): Promise<ConnectKnowledgeBase[]> {
  const sees = hasPerm(session.permissions, PERMISSIONS.KNOWLEDGE_READ) || hasPerm(session.permissions, PERMISSIONS.KNOWLEDGE_MANAGE);
  if (!sees || !(await sessionKnowledgeAccess(session)).enabled) return [];
  const company = companyOf(session);
  return prisma.vectorStore.findMany({
    where: company ? { orgId: company } : {},
    select: { id: true, name: true },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    take: MAX_GUIDE_KNOWLEDGE_BASES,
  });
}

export async function loadConnectGuide(): Promise<ConnectGuideData> {
  const session = await requirePermission(PERMISSIONS.KEYS_READ);
  const [keyCount, enabled, knowledgeBases] = await Promise.all([
    prisma.virtualKey.count({ where: { ...keyScope(session), kind: "api" } }),
    enabledModelChoices(),
    guideKnowledgeBases(session),
  ]);
  const choices = enabled.filter((choice) => choice.role === "chat");
  return {
    keyCount,
    models: {
      api: choices.filter((choice) => listedIn(choice, "api")).map((choice) => choice.alias),
      subscription: choices.filter((choice) => listedIn(choice, "subscription")).map((choice) => choice.alias),
    },
    canCreateKey: hasPerm(session.permissions, PERMISSIONS.KEYS_MANAGE),
    canSeeLogs: hasPerm(session.permissions, PERMISSIONS.SPEND_READ),
    knowledgeBases,
  };
}
