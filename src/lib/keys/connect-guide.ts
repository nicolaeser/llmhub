import "server-only";

import db from "@/lib/db/prisma";
import { requirePermission } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { listedIn } from "@/lib/gateway/routing/route-pool";
import { companyOf, keyScope } from "@/lib/auth/scope";
import { enabledModelChoices } from "@/lib/models/aliases";
import { sessionKnowledgeAccess } from "@/lib/rag/access";
import { loadAccessibleMcpTargets } from "@/lib/tool-setup/tickets";
import type { ConnectMcpTarget } from "@/lib/tool-setup/manifest";
import type { AuthenticatedSession } from "@/types/auth";
import type { ConnectGuideData, ConnectKnowledgeBase } from "@/types/api-ref";

export type { ConnectMcpTarget };

export type ConnectGuidePayload = ConnectGuideData & {
  mcpTargets: ConnectMcpTarget[];
};

const MAX_GUIDE_KNOWLEDGE_BASES = 200;

async function guideKnowledgeBases(session: AuthenticatedSession): Promise<ConnectKnowledgeBase[]> {
  const sees = hasPerm(session.permissions, PERMISSIONS.KNOWLEDGE_READ) || hasPerm(session.permissions, PERMISSIONS.KNOWLEDGE_MANAGE);
  if (!sees || !(await sessionKnowledgeAccess(session)).enabled) return [];
  const company = companyOf(session);
  return db.orm.public.VectorStore.select("id", "name")
    .where({ orgId: company || undefined })
    .orderBy([(store) => store.name.asc(), (store) => store.id.asc()])
    .limit(MAX_GUIDE_KNOWLEDGE_BASES)
    .all();
}

async function scopedKeyCount(session: AuthenticatedSession): Promise<number> {
  const scope = keyScope(session);
  const counted = await db.orm.public.VirtualKey.where({ orgId: scope.orgId, userId: scope.userId, kind: "api" })
    .where((key) => key.connectShare.none())
    .aggregate((aggregate) => ({ keys: aggregate.count() }));
  return counted.keys;
}

export async function loadConnectGuide(): Promise<ConnectGuidePayload> {
  const session = await requirePermission(PERMISSIONS.KEYS_READ);
  const [keyCount, enabled, knowledgeBases, mcpTargets] = await Promise.all([
    scopedKeyCount(session),
    enabledModelChoices(),
    guideKnowledgeBases(session),
    loadAccessibleMcpTargets(session),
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
    mcpTargets,
  };
}
