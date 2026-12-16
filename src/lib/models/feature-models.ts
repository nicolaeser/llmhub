import "server-only";

import db from "@/lib/db/prisma";
import { modelAlias } from "@/lib/gateway/catalog/model-alias";
import { env } from "@/lib/env";
import { REDACTOR_ALIAS } from "@/lib/bootstrap/redactor-provider";
import { getEnterprise, getPiiDetector, normalizeSemanticCache, normalizeVectorDefaults } from "@/lib/settings/enterprise";
import { BUILDER_JEV_MODEL_KEY, BUILDER_MODEL_KEY } from "@/schemas/mcp";
import type { ModelRole } from "@/lib/models/model-role";
import type { FeatureModelRole, ModelFeature } from "@/types/models";

type SettingReader = () => Promise<string>;

async function vectorDefault(field: "embedding_model" | "ocr_model" | "rerank_model"): Promise<string> {
  return normalizeVectorDefaults((await getEnterprise()).vector_stores)[field];
}

type RoleReaders = ReadonlyMap<FeatureModelRole, SettingReader>;

function readers(entries: [FeatureModelRole, SettingReader][]): RoleReaders {
  return new Map(entries);
}

export const FEATURE_MODELS: ReadonlyMap<ModelFeature, RoleReaders> = new Map<ModelFeature, RoleReaders>([
  [
    "mcp_builder",
    readers([
      ["chat", async () => (await db.orm.public.Setting.where({ key: BUILDER_MODEL_KEY }).first())?.value ?? ""],
      ["jev", async () => (await db.orm.public.Setting.where({ key: BUILDER_JEV_MODEL_KEY }).first())?.value ?? ""],
    ]),
  ],
  ["catalog", readers([["jev", async () => (await getEnterprise()).catalog_jev?.alias ?? ""]])],
  ["cache", readers([["embedding", async () => normalizeSemanticCache((await getEnterprise()).cache_semantic).model]])],
  [
    "knowledge",
    readers([
      ["embedding", () => vectorDefault("embedding_model")],
      ["ocr", () => vectorDefault("ocr_model")],
      ["rerank", () => vectorDefault("rerank_model")],
    ]),
  ],
  [
    "pii",
    readers([["redaction", async () => (await getPiiDetector()).model || (env.LLMHUB_REDACTOR_URL ? REDACTOR_ALIAS : "")]]),
  ],
]);

export const ROLE_KIND: Record<FeatureModelRole, ModelRole> = {
  chat: "chat",
  jev: "chat",
  embedding: "embedding",
  ocr: "ocr",
  rerank: "rerank",
  redaction: "redaction",
};

export function featureRoles(feature: ModelFeature): FeatureModelRole[] {
  return [...(FEATURE_MODELS.get(feature)?.keys() ?? [])];
}

export async function featureModel(feature: ModelFeature, role: FeatureModelRole): Promise<string> {
  const read = FEATURE_MODELS.get(feature)?.get(role);
  return typeof read === "function" ? modelAlias(await read()) : "";
}
