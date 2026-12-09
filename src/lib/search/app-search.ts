import "server-only";
import { loadUsersConsole } from "@/lib/auth/users";
import { loadKeysPage } from "@/lib/keys/manage";
import { loadMcpServerList } from "@/lib/mcp/servers";
import { loadModels } from "@/lib/models/groups";
import { loadProviderConsole } from "@/lib/providers/connections";
import { loadKnowledge } from "@/lib/rag/knowledge";
import { loadGuardrails } from "@/lib/settings/guardrail-policies";
import { loadStructure } from "@/lib/tenancy/structure";
import { errorFields } from "@/lib/logging/format";
import { logger } from "@/lib/logging/logger";
import type { SearchGroup, SearchItem, SearchKind, SearchResult } from "@/types/search";

type Source = { kinds: SearchKind[]; load: () => Promise<Partial<Record<SearchKind, SearchItem[]>>> };

const REFUSALS = /^(FORBIDDEN|PLATFORM_ONLY|UNAUTHORIZED|NOT_FOUND)$/;

function refused(err: unknown): boolean {
  const code = (err as { code?: unknown }).code;
  const message = err instanceof Error ? err.message : "";
  return REFUSALS.test(typeof code === "string" ? code : "") || REFUSALS.test(message);
}

const item = (id: string, title: string, subtitle: string, target: SearchItem["target"]): SearchItem => ({
  id,
  title,
  subtitle,
  target,
});

const SOURCES: Source[] = [
  {
    kinds: ["key"],
    load: async () => ({
      key: (await loadKeysPage()).keys.map((key) =>
        item(key.token_id, key.key_alias || key.key_name, key.key_name, { kind: "key", id: key.token_id }),
      ),
    }),
  },
  {
    kinds: ["console-user"],
    load: async () => ({
      "console-user": (await loadUsersConsole()).users.map((user) =>
        item(user.id, user.username, user.email, { kind: "console-user", id: user.id }),
      ),
    }),
  },
  {
    kinds: ["company", "department", "project", "person"],
    load: async () => {
      const structure = await loadStructure();
      const company = new Map(structure.orgs.map((org) => [org.id, org.alias]));
      const within = (orgId: string) => company.get(orgId) ?? "";
      return {
        company: structure.orgs.map((org) => item(org.id, org.alias, "", { kind: "company", id: org.id })),
        department: structure.teams.map((team) =>
          item(team.id, team.alias, within(team.orgId), { kind: "department", id: team.id, params: { companyId: team.orgId } }),
        ),
        project: structure.projects.map((project) =>
          item(project.id, project.alias, within(project.orgId), {
            kind: "project",
            id: project.id,
            params: { companyId: project.orgId },
          }),
        ),
        person: structure.members.map((member) =>
          item(member.id, member.alias, within(member.orgId), { kind: "person", id: member.id, params: { companyId: member.orgId } }),
        ),
      };
    },
  },
  {
    kinds: ["provider", "subscription-account"],
    load: async () => {
      const providers = (await loadProviderConsole()).connected;
      return {
        provider: providers
          .filter((provider) => !provider.signIn)
          .map((provider) => item(provider.id, provider.name, provider.kind, { kind: "provider", id: provider.id })),
        "subscription-account": providers
          .filter((provider) => provider.signIn)
          .map((provider) =>
            item(provider.id, provider.name, provider.kind, { kind: "subscription-account", id: provider.id }),
          ),
      };
    },
  },
  {
    kinds: ["model-group"],
    load: async () => ({
      "model-group": (await loadModels()).groups.map((group) =>
        item(group.alias, group.alias, group.displayName || group.vendor, { kind: "model-group", id: group.alias }),
      ),
    }),
  },
  {
    kinds: ["guardrails"],
    load: async () => ({
      guardrails: (await loadGuardrails()).overrides.map(({ target }) =>
        item(target.id, target.alias, target.path.join(" / "), {
          kind: "guardrails",
          id: target.id,
          params: { scope: target.scope },
        }),
      ),
    }),
  },
  {
    kinds: ["knowledge"],
    load: async () => ({
      knowledge: (await loadKnowledge()).stores.map((store) =>
        item(store.id, store.name, "", { kind: "knowledge", id: store.id }),
      ),
    }),
  },
  {
    kinds: ["mcp-server"],
    load: async () => ({
      "mcp-server": (await loadMcpServerList()).servers.map((server) =>
        item(server.id, server.name, "", { kind: "mcp-server", id: server.id }),
      ),
    }),
  },
];

const ORDER: SearchKind[] = SOURCES.flatMap((source) => source.kinds);

export async function searchConsole(input: { q: string; limit: number }): Promise<SearchResult> {
  const needle = input.q.trim().toLocaleLowerCase();
  const matches = (entry: SearchItem) =>
    entry.title.toLocaleLowerCase().includes(needle) || entry.subtitle.toLocaleLowerCase().includes(needle);
  const settled = await Promise.allSettled(SOURCES.map((source) => source.load()));
  const found = new Map<SearchKind, SearchItem[]>();
  settled.forEach((result, index) => {
    if (result.status === "rejected") {
      if (!refused(result.reason)) {
        logger.warn("search.source_failed", { kinds: SOURCES[index].kinds.join(","), ...errorFields(result.reason) });
      }
      return;
    }
    for (const [kind, items] of Object.entries(result.value) as [SearchKind, SearchItem[]][]) {
      const hits = items.filter(matches).slice(0, input.limit);
      if (hits.length) found.set(kind, hits);
    }
  });
  const groups: SearchGroup[] = ORDER.flatMap((kind) => {
    const items = found.get(kind);
    return items ? [{ kind, items }] : [];
  });
  return { groups };
}
