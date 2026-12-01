import "server-only";

import { requirePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import type { KnowledgeLevel, KnowledgeSession } from "@/types/knowledge";

export async function requireKnowledge(level: KnowledgeLevel): Promise<KnowledgeSession> {
  return requirePermission(level === "manage" ? PERMISSIONS.KNOWLEDGE_MANAGE : PERMISSIONS.KNOWLEDGE_READ);
}

export async function assertKnowledgeEnabled(orgId: string | null): Promise<void> {
  void orgId;
}
