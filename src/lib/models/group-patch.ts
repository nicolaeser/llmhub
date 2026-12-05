import "server-only";
import db from "@/lib/db/prisma";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { asStringArray } from "@/lib/gateway/core";
import { modelAlias } from "@/lib/gateway/catalog/model-alias";
import { updateModelGroup } from "@/lib/models/groups";
import type { ModelGroupPatch } from "@/types/models";

export async function patchModelGroup(alias: string, patch: ModelGroupPatch) {
  await requirePlatformPermission(PERMISSIONS.MODELS_MANAGE);
  const existing = await db.orm.public.ModelGroup.where({ alias: modelAlias(alias) }).first();
  if (!existing) throw new Error("NOT_FOUND");
  return updateModelGroup({
    ...patch,
    alias: existing.alias,
    strategy: patch.strategy ?? existing.strategy,
    billingMode: patch.billingMode ?? existing.billingMode,
    numRetries: patch.numRetries ?? existing.numRetries,
    overflowGroup: patch.overflowGroup ?? existing.overflowGroup,
    fallbackGroups: patch.fallbackGroups ?? asStringArray(existing.fallbackGroups),
  });
}
