import "server-only";
import { digest } from "@/lib/crypto";
import db from "@/lib/db/prisma";
import { modelPermitted } from "@/lib/gateway/access/gate";
import { consolePrincipal } from "@/lib/gateway/access/principal";
import { attachModelFacts } from "@/lib/gateway/routing/model-facts";
import { routable } from "@/lib/gateway/routing/route-pool";
import { modelRole } from "@/lib/models/model-role";
import { chatRoutes, requireChat } from "@/lib/chat/access";
import {
  CHAT_ACCEPTED_TYPES,
  CHAT_MAX_ATTACHMENT_BYTES,
  CHAT_MAX_ATTACHMENTS,
  CHAT_MAX_MESSAGE_CHARS,
  CHAT_MAX_MODEL_ID,
} from "@/lib/chat/constants";
import { chatKnowledgeList } from "@/lib/chat/knowledge";
import { chatModelCapabilities, knownModelLimit } from "@/lib/chat/model-capabilities";
import { chatServerGrants, kindOf, listedTools, type ChatServerGrants } from "@/lib/chat/toolset";
import type { AuthenticatedSession } from "@/types/auth";
import type { ChatModel, ChatModelTarget, ChatServer, ChatSettingsResolved, ChatSetup } from "@/types/chat";
import type { FactTarget } from "@/types/routing";

function subscriptionModelId(alias: string): string {
  const id = `Subscription/${alias}`;
  return id.length <= CHAT_MAX_MODEL_ID ? id : `Subscription#${digest(alias)}`;
}

async function chatChoicesFor(session: AuthenticatedSession) {
  const principal = consolePrincipal(session);
  const routes = chatRoutes(session);
  const groups = await db.orm.public.ModelGroup.where({ enabled: true })
    .select("alias", "displayName", "vendor")
    .include("deployments", (deployments) =>
      deployments.select("kind", "model", "providerId").include("provider", (provider) => provider.select("kind", "internal", "restricted")),
    )
    .orderBy((group) => group.alias.asc())
    .all();
  return groups.flatMap((group) => {
    const { alias, displayName, vendor } = group;
    if (!modelPermitted(principal, alias)) return [];
    return routes.flatMap((route) => {
      const deployments = group.deployments.filter(routable(route)).filter((dep) => !dep.provider?.restricted);
      const emptyApiGroup = route === "api" && group.deployments.length === 0;
      if (!deployments.length && !emptyApiGroup) return [];
      const names = [...deployments.map((dep) => dep.model), alias, displayName];
      if (modelRole(names) !== "chat") return [];
      const id = route === "api" ? alias : subscriptionModelId(alias);
      const targets = deployments.map((dep): FactTarget => ({ kind: dep.kind, model: dep.model, provider_id: dep.providerId ?? "" }));
      return [{ id, route, alias, label: displayName || alias, provider: vendor.trim() || null, names, targets }];
    });
  });
}

export async function chatModelIds(session: AuthenticatedSession): Promise<string[]> {
  return (await chatChoicesFor(session)).map((choice) => choice.id);
}

function contextOf(targets: readonly FactTarget[]): number | null {
  const known = targets.map((target) => target.facts?.contextLength ?? 0).filter((length) => length > 0);
  return known.length ? Math.min(...known) : null;
}

function chatModelView(choice: Awaited<ReturnType<typeof chatChoicesFor>>[number]): ChatModel {
  const { id, route, label, provider, names, targets } = choice;
  const capabilities = chatModelCapabilities(names);
  return {
    id,
    route,
    label,
    provider,
    ...capabilities,
    vision: knownModelLimit(id, "vision") ? false : capabilities.vision,
    tools: knownModelLimit(id, "tools") ? false : capabilities.tools,
    contextTokens: contextOf(targets),
  };
}

export async function loadChatModels(session: AuthenticatedSession): Promise<ChatModel[]> {
  const choices = await chatChoicesFor(session);
  await attachModelFacts(choices.flatMap((choice) => choice.targets));
  return choices.map(chatModelView);
}

export async function chatModelInfo(session: AuthenticatedSession, id: string): Promise<ChatModelTarget | null> {
  const choice = (await chatChoicesFor(session)).find((model) => model.id === id);
  if (!choice) return null;
  await attachModelFacts(choice.targets);
  return { ...chatModelView(choice), alias: choice.alias };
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
