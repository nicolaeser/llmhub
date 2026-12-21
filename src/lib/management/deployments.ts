import "server-only";
import db from "@/lib/db/prisma";
import type { z } from "zod";
import type { modelAliasCreateSchema } from "@/schemas/management";
import type { DeploymentInput, PriceWindow } from "@/types/models";

export function priceWindowInputs(schedule: z.infer<typeof modelAliasCreateSchema>["price_schedule"] | undefined): PriceWindow[] | undefined {
  return schedule?.map((window) => ({
    start: window.start,
    end: window.end,
    priceInput: window.price_input_per_1k,
    priceOutput: window.price_output_per_1k,
  }));
}

type StoredDeployment = { id: string; kind: string; baseUrl: string; providerId: string | null };

export async function deploymentInputs(
  deployments: z.infer<typeof modelAliasCreateSchema>["deployments"],
  stored: StoredDeployment[] = [],
): Promise<DeploymentInput[]> {
  const ids = [...new Set(deployments.map((dep) => dep.provider_id).filter((id): id is string => Boolean(id)))];
  const providers = ids.length
    ? await db.orm.public.ProviderConnection.where((provider) => provider.id.in(ids))
        .select("id", "kind")
        .all()
    : [];
  const kinds = new Map(providers.map((row) => [row.id, row.kind]));
  return deployments.map((dep) => {
    const kept = dep.id ? stored.find((row) => row.id === dep.id && row.providerId === (dep.provider_id || null)) : undefined;
    return {
      ...(dep.id ? { id: dep.id } : {}),
      kind: dep.kind ?? kept?.kind ?? (dep.provider_id ? kinds.get(dep.provider_id) : undefined) ?? "openai_compat",
      baseUrl: dep.base_url ?? kept?.baseUrl ?? "",
      model: dep.model,
      weight: dep.weight,
      costInput: dep.cost_input_per_1k,
      costOutput: dep.cost_output_per_1k,
      providerId: dep.provider_id ?? null,
    };
  });
}
