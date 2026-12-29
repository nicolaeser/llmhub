import type { ChatModel } from "@/types/chat";

export type ModelGroup = { id: string; vendor: string | null; models: ChatModel[] };

export type ModelHint = { capability: "vision" | "tools" | "reasoning"; has: boolean };
export type ModelFilter = "all" | ChatModel["route"];

const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

function vendorOf(model: ChatModel): string | null {
  return model.provider?.trim() || null;
}

function folded(text: string): string {
  return text.trim().toLowerCase();
}

export function modelGroups(models: readonly ChatModel[], filter: ModelFilter = "all"): ModelGroup[] {
  const groups = new Map<string, ModelGroup>();
  for (const model of models) {
    if (filter !== "all" && model.route !== filter) continue;
    const vendor = vendorOf(model);
    const key = vendor === null ? "" : folded(vendor);
    const group = groups.get(key) ?? { id: `vendor:${key}`, vendor, models: [] };
    group.models.push(model);
    groups.set(key, group);
  }
  return [...groups.values()]
    .map((group) => ({
      ...group,
      models: group.models.sort(
        (a, b) => collator.compare(a.label, b.label) || collator.compare(a.route, b.route) || collator.compare(a.id, b.id),
      ),
    }))
    .sort((a, b) => {
      if (a.vendor === null || b.vendor === null) return a.vendor === b.vendor ? 0 : a.vendor === null ? 1 : -1;
      return collator.compare(a.vendor, b.vendor);
    });
}

function labelKey(model: ChatModel): string {
  return `${model.route}\u0000${folded(vendorOf(model) ?? "")}\u0000${folded(model.label)}`;
}

export function sharedLabels(models: readonly ChatModel[]): Set<string> {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const model of models) {
    const label = labelKey(model);
    if (seen.has(label)) shared.add(label);
    seen.add(label);
  }
  return shared;
}

export function needsId(model: ChatModel, shared: ReadonlySet<string>): boolean {
  return model.label !== model.id && shared.has(labelKey(model));
}

export function modelHints(model: ChatModel): ModelHint[] {
  const hints: ModelHint[] = [];
  if (model.vision !== null) hints.push({ capability: "vision", has: model.vision });
  if (model.tools !== null) hints.push({ capability: "tools", has: model.tools });
  if (model.reasoning === true) hints.push({ capability: "reasoning", has: true });
  return hints;
}

export function modelSearchText(model: ChatModel, routeLabel: string): string {
  return [model.label, model.label === model.id ? "" : model.id, vendorOf(model), routeLabel].filter(Boolean).join(" ");
}
