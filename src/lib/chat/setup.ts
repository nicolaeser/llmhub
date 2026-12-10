import "server-only";
import db from "@/lib/db/prisma";
import { modelPermitted } from "@/lib/gateway/access/gate";
import { consolePrincipal } from "@/lib/gateway/access/principal";
import { attachModelFacts } from "@/lib/gateway/routing/model-facts";
import { routable } from "@/lib/gateway/routing/route-pool";
import { apiModelChoices } from "@/lib/models/aliases";
import { chatChoices } from "@/lib/models/model-role";
import { requireChat } from "@/lib/chat/access";
import {
  CHAT_ACCEPTED_TYPES,
  CHAT_MAX_ATTACHMENT_BYTES,
  CHAT_MAX_ATTACHMENTS,
  CHAT_MAX_MESSAGE_CHARS,
} from "@/lib/chat/constants";
import { chatKnowledgeList } from "@/lib/chat/knowledge";
import { chatModelCapabilities } from "@/lib/chat/model-capabilities";
import { chatServerGrants, kindOf, listedTools, type ChatServerGrants } from "@/lib/chat/toolset";
import type { AuthenticatedSession } from "@/types/auth";
import type { ChatModel, ChatServer, ChatSettingsResolved, ChatSetup } from "@/types/chat";
import type { FactTarget } from "@/types/routing";

type RouteRow = {
  kind: string;
  model: string;
  providerId: string | null;
  provider: { name: string; kind: string; internal: boolean } | null;
};

async function chatChoicesFor(session: AuthenticatedSession) {
  const principal = consolePrincipal(session);
  return chatChoices(await apiModelChoices()).filter((choice) => modelPermitted(principal, choice.alias));
}

export async function chatModelIds(session: AuthenticatedSession): Promise<string[]> {
  return (await chatChoicesFor(session)).map((choice) => choice.alias);
}

function providerName(routes: readonly RouteRow[]): string | null {
  const names = new Set(routes.map((route) => route.provider?.name || route.kind).filter(Boolean));
  return names.size === 1 ? [...names][0]! : null;
}

function contextOf(targets: readonly FactTarget[]): number | null {
  const known = targets.map((target) => target.facts?.contextLength ?? 0).filter((length) => length > 0);
  return known.length ? Math.min(...known) : null;
}

export async function loadChatModels(session: AuthenticatedSession): Promise<ChatModel[]> {
  const choices = await chatChoicesFor(session);
  if (!choices.length) return [];
  const groups = await db.orm.public.ModelGroup.where((group) => group.alias.in(choices.map((choice) => choice.alias)))
    .select("alias", "displayName")
    .include("deployments", (deployments) =>
      deployments.select("kind", "model", "providerId").include("provider", (provider) => provider.select("name", "kind", "internal")),
    )
    .all();
  const byAlias = new Map(groups.map((group) => [group.alias, group]));
  const routesByAlias = new Map(
    choices.map((choice) => [choice.alias, (byAlias.get(choice.alias)?.deployments ?? []).filter(routable("api")) as RouteRow[]]),
  );
  const targets = new Map(
    [...routesByAlias].map(([alias, routes]) => [
      alias,
      routes.map((route): FactTarget => ({ kind: route.kind, model: route.model, provider_id: route.providerId ?? "" })),
    ]),
  );
  await attachModelFacts([...targets.values()].flat());
  return choices.map((choice) => {
    const routes = routesByAlias.get(choice.alias) ?? [];
    const names = [...routes.map((route) => route.model), choice.alias, byAlias.get(choice.alias)?.displayName ?? ""];
    return {
      id: choice.alias,
      label: choice.label || choice.alias,
      provider: providerName(routes),
      ...chatModelCapabilities(names),
      contextTokens: contextOf(targets.get(choice.alias) ?? []),
    };
  });
}

export async function chatModelInfo(session: AuthenticatedSession, alias: string): Promise<ChatModel | null> {
  return (await loadChatModels(session)).find((model) => model.id === alias) ?? null;
}

function instanceNames(grants: ChatServerGrants, serverId: string): string[] {
  return (grants.connections.get(serverId) ?? []).map((connection) => connection.name);
}

function onlyInstance(grants: ChatServerGrants, serverId: string): string | null {
  const connections = grants.connections.get(serverId) ?? [];
  return connections.length === 1 && connections[0]!.scope !== "default" ? connections[0]!.name : null;
}

export function chatServersOf(grants: ChatServerGrants): ChatServer[] {
  const entries = [
    ...grants.servers.map((server) => ({ server, needsSignIn: false })),
    ...grants.lacking.map((server) => ({ server, needsSignIn: true })),
  ];
  return entries
    .flatMap(({ server, needsSignIn }) => {
      const kind = kindOf(server.serverId, grants);
      const tools = listedTools(server, kind);
      if (!tools) return [];
      return [
        {
          id: server.serverId,
          name: server.serverName,
          description: grants.meta.get(server.serverId)?.description || null,
          icon: null,
          instance: needsSignIn ? null : onlyInstance(grants, server.serverId),
          tools,
          defaultEnabled: !needsSignIn,
          needsSignIn,
          kind,
          instances: needsSignIn ? [] : instanceNames(grants, server.serverId),
        },
      ];
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export async function defaultChatSettings(session: AuthenticatedSession): Promise<ChatSettingsResolved> {
  const grants = await chatServerGrants(consolePrincipal(session));
  return {
    system: "",
    serverIds: chatServersOf(grants)
      .filter((server) => server.defaultEnabled)
      .map((server) => server.id),
    knowledgeIds: [],
    imageGeneration: grants.image !== null,
    reasoning: "off",
  };
}

async function lastUsedModel(userId: string): Promise<string | null> {
  const row = await db.orm.public.ChatConversation.where({ userId })
    .select("model")
    .orderBy([(conversation) => conversation.updatedAt.desc(), (conversation) => conversation.id.desc()])
    .first();
  return row?.model ?? null;
}

export async function loadChatSetup(): Promise<ChatSetup> {
  const session = await requireChat();
  const [models, grants, knowledge, recent] = await Promise.all([
    loadChatModels(session),
    chatServerGrants(consolePrincipal(session)),
    chatKnowledgeList(session),
    lastUsedModel(session.user.id),
  ]);
  const defaultModel = recent && models.some((model) => model.id === recent) ? recent : (models[0]?.id ?? null);
  return {
    defaultModel,
    models,
    servers: chatServersOf(grants),
    knowledge,
    imageGeneration: { available: grants.image !== null, model: grants.image?.model ?? null },
    limits: {
      maxAttachments: CHAT_MAX_ATTACHMENTS,
      maxAttachmentBytes: CHAT_MAX_ATTACHMENT_BYTES,
      acceptedTypes: [...CHAT_ACCEPTED_TYPES],
      maxMessageChars: CHAT_MAX_MESSAGE_CHARS,
    },
  };
}
