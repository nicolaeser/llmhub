import "server-only";
import db from "@/lib/db/prisma";
import { roleTemplateKeys, roleTemplates } from "@/lib/auth/permissions";
import { ensureRedactorProvider } from "@/lib/bootstrap/redactor-provider";
import { adoptRetentionDefaults } from "@/lib/bootstrap/retention-defaults";
import { adoptKnowledgePermissions } from "@/lib/bootstrap/knowledge-permissions";
import { adoptMcpAccessRework } from "@/lib/bootstrap/mcp-access";
import { adoptMcpInstances } from "@/lib/bootstrap/mcp-instances";
import { adoptJevSource } from "@/lib/bootstrap/jev-source";
import { adoptChatPermission } from "@/lib/bootstrap/chat-permission";
import { adoptIdentityProviders } from "@/lib/auth/identity-provider-adoption";
import { backfillDocumentBytes } from "@/lib/rag/limits";

const TEMPLATES_SEEDED = "role_templates_seeded";

let pending: Promise<void> | null = null;

async function seedRoleTemplates(): Promise<void> {
  const seeded = await db.orm.public.Setting.where({ key: TEMPLATES_SEEDED }).first();
  if (seeded) return;
  for (const templateKey of roleTemplateKeys) {
    await db.orm.public.Role.createAndCount([{ templateKey, permissions: [...roleTemplates[templateKey]] }], {
      onConflict: "skip",
      conflictOn: ["templateKey"],
    });
  }
  await db.orm.public.Setting.createAndCount([{ key: TEMPLATES_SEEDED, value: "1" }], { onConflict: "skip" });
}

async function upsertCatalog(): Promise<void> {
  await seedRoleTemplates();

  await db.orm.public.Setting.createAndCount(
    [
      {
        key: "enterprise",
        value: JSON.stringify({
          cache_ttl_seconds: 0,
          pii: { enabled: true, mode: "mask", output: true },
        }),
      },
    ],
    { onConflict: "skip" },
  );
  await adoptRetentionDefaults();
  await adoptKnowledgePermissions();
  await adoptMcpAccessRework();
  await adoptMcpInstances();
  await adoptJevSource();
  await adoptIdentityProviders();
  await adoptChatPermission();
  await backfillDocumentBytes();
  await ensureRedactorProvider();
}

export function ensureSystemCatalog(): Promise<void> {
  if (!pending) pending = upsertCatalog();
  return pending;
}
