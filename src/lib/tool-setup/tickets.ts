import "server-only";

import db from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { AuthError } from "@/lib/auth/errors";
import { requireActor } from "@/lib/auth/guards";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { companyOf } from "@/lib/auth/scope";
import { digest, open, randomToken, seal } from "@/lib/crypto";
import { env } from "@/lib/env";
import { consolePrincipal } from "@/lib/gateway/access/principal";
import { ApiProblem } from "@/lib/http/problem";
import { MCP_KB_PATH, MCP_SYSTEM_PATH, mcpEndpointPath } from "@/lib/mcp/endpoint-paths";
import { grantableKnowledgeBases } from "@/lib/mcp/kb-endpoint";
import { chainOf } from "@/lib/mcp/resolve";
import { KB_ENTRY_NAME, kbServerName, SERVER_SLUG_FALLBACK, SYSTEM_ENTRY_NAME, uniqueSlugs } from "@/lib/mcp/server-slug";
import { systemPermissionChoices } from "@/lib/mcp/system/access";
import { loadMcpServers } from "@/lib/mcp/toolset";
import { sessionKnowledgeAccess } from "@/lib/rag/access";
import type { AuthenticatedSession } from "@/types/auth";
import {
  isSetupTicket,
  isSetupTool,
  SETUP_TICKET_PREFIX,
  setupPlanSchema,
  setupTicketRequestSchema,
  type ConnectMcpTarget,
  type CreatedSetupTicket,
  type SetupMcpEntry,
  type SetupMcpTargetRef,
  type SetupPlan,
} from "./manifest";
import { renderSetupScript } from "./scripts";

export { isSetupTicket, SETUP_TICKET_PREFIX };

export const SETUP_TICKET_TTL_MS = 10 * 60 * 1000;

function parseOrigin(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
      return null;
    }
    if (!/^[a-z0-9._:[\]-]+$/i.test(parsed.host)) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function canonicalOrigin(inputOrigin?: string): string {
  const configuredRaw = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configuredRaw) {
    const configured = parseOrigin(configuredRaw);
    if (!configured) throw new Error("INVALID_URL");
    return configured;
  }
  if (env.NODE_ENV === "development" && inputOrigin) {
    const fallback = parseOrigin(inputOrigin);
    if (fallback) return fallback;
  }
  const fallbackDefault = parseOrigin(env.NEXT_PUBLIC_APP_URL);
  if (!fallbackDefault) throw new Error("INVALID_URL");
  return fallbackDefault;
}

export function canSeeConnectMcp(session: Pick<AuthenticatedSession, "permissions">): boolean {
  return hasPerm(session.permissions, PERMISSIONS.MCP_CONNECT);
}

export async function loadAccessibleMcpTargets(session: AuthenticatedSession): Promise<ConnectMcpTarget[]> {
  if (!canSeeConnectMcp(session)) return [];
  const company = companyOf(session);
  const principal = consolePrincipal(session);
  const [loadedServers, kbAccess] = await Promise.all([
    loadMcpServers(chainOf(principal)),
    sessionKnowledgeAccess(session),
  ]);
  const stores = kbAccess.enabled
    ? await grantableKnowledgeBases({
        userId: session.user.id,
        orgId: company,
        projectId: null,
        memberId: null,
      })
    : [];

  const serverSlugs = uniqueSlugs(
    loadedServers.servers.map((server) => ({ id: server.serverId, name: server.serverName })),
    [KB_ENTRY_NAME, SYSTEM_ENTRY_NAME],
  );
  const serverTargets: ConnectMcpTarget[] = loadedServers.servers.map((server) => ({
    id: `server:${server.serverId}`,
    kind: "server",
    serverId: server.serverId,
    name: serverSlugs.get(server.serverId) ?? SERVER_SLUG_FALLBACK,
    title: server.serverName,
    path: mcpEndpointPath({ kind: "server", serverId: server.serverId }),
  }));

  const kbTargets: ConnectMcpTarget[] = [];
  if (stores.length > 0) {
    kbTargets.push({
      id: "kb",
      kind: "kb",
      storeId: null,
      name: KB_ENTRY_NAME,
      title: "Knowledge bases",
      path: MCP_KB_PATH,
    });
    const kbSlugs = uniqueSlugs(
      stores.map((store) => ({ id: store.id, name: kbServerName(store.name) })),
      [KB_ENTRY_NAME, SYSTEM_ENTRY_NAME, ...serverSlugs.values()],
    );
    for (const store of stores) {
      kbTargets.push({
        id: `kb:${store.id}`,
        kind: "kb",
        storeId: store.id,
        name: kbSlugs.get(store.id) ?? kbServerName(store.name),
        title: store.name || store.id,
        path: mcpEndpointPath({ kind: "kb", storeId: store.id }),
      });
    }
  }

  const systemTargets: ConnectMcpTarget[] =
    systemPermissionChoices(session).length > 0
      ? [
          {
            id: "system",
            kind: "system",
            name: SYSTEM_ENTRY_NAME,
            title: "LLM Hub",
            path: MCP_SYSTEM_PATH,
          },
        ]
      : [];

  return [...serverTargets, ...kbTargets, ...systemTargets];
}

function resolveMcpEntries(
  requested: readonly SetupMcpTargetRef[],
  accessible: readonly ConnectMcpTarget[],
  origin: string,
): SetupMcpEntry[] {
  const servers = new Map<string, ConnectMcpTarget>();
  const kbs = new Map<string | null, ConnectMcpTarget>();
  let systemTarget: ConnectMcpTarget | null = null;
  for (const target of accessible) {
    if (target.kind === "server") servers.set(target.serverId, target);
    else if (target.kind === "kb") kbs.set(target.storeId, target);
    else systemTarget = target;
  }

  const seen = new Set<string>();
  const entries: SetupMcpEntry[] = [];
  for (const ref of requested) {
    const matched =
      ref.kind === "server"
        ? (servers.get(ref.serverId) ?? null)
        : ref.kind === "kb"
          ? (kbs.get(ref.storeId) ?? null)
          : systemTarget;
    if (!matched) throw new AuthError("FORBIDDEN");
    if (seen.has(matched.id)) continue;
    seen.add(matched.id);
    entries.push({
      name: matched.name,
      title: matched.title,
      url: `${origin}${matched.path}`,
    });
  }
  if (!entries.length) throw new Error("VALIDATION");
  return entries;
}

export async function createSetupTicket(raw: unknown): Promise<CreatedSetupTicket> {
  const session = await requireActor();
  const canLlm = hasPerm(session.permissions, PERMISSIONS.KEYS_READ);
  const canMcp = canSeeConnectMcp(session);
  if (!canLlm && !canMcp) throw new AuthError("FORBIDDEN");

  const parsed = setupTicketRequestSchema.safeParse(raw);
  if (!parsed.success) throw new Error("VALIDATION");
  const input = parsed.data;
  if (!isSetupTool(input.tool)) throw new Error("SETUP_TOOL_UNSUPPORTED");

  if ((input.mode === "llm" || input.mode === "combined") && !canLlm) {
    throw new AuthError("FORBIDDEN");
  }
  if ((input.mode === "mcp" || input.mode === "combined") && !canMcp) {
    throw new AuthError("FORBIDDEN");
  }

  const origin = canonicalOrigin(input.origin);
  const mcpEntries = input.mcp
    ? resolveMcpEntries(input.mcp.targets, await loadAccessibleMcpTargets(session), origin)
    : undefined;

  const plan = setupPlanSchema.parse({
    tool: input.tool,
    mode: input.mode,
    ...(input.llm
      ? {
          llm: {
            route: input.llm.route,
            origin,
            ...(input.llm.apiKey ? { apiKey: input.llm.apiKey } : {}),
            ...(input.llm.model ? { model: input.llm.model } : {}),
            ...(input.llm.models?.length ? { models: input.llm.models } : {}),
            disableGatewayMcp: input.mode === "combined" ? true : Boolean(input.llm.disableGatewayMcp),
          },
        }
      : {}),
    ...(mcpEntries && input.mcp
      ? {
          mcp: {
            auth: input.mcp.auth,
            ...(input.mcp.token ? { token: input.mcp.token } : {}),
            entries: mcpEntries,
          },
        }
      : {}),
  });

  const ticket = `${SETUP_TICKET_PREFIX}${randomToken()}`;
  const tokenHash = digest(ticket);
  const expiresAt = new Date(Date.now() + SETUP_TICKET_TTL_MS);
  const payload = seal(JSON.stringify(plan));

  const created = await db.orm.public.SetupTicket.select("id").create({
    tokenHash,
    userId: session.user.id,
    tool: plan.tool,
    payload,
    expiresAt,
  });

  await writeAudit({
    actor: session.user.id,
    action: "setup_ticket.create",
    objectType: "setup_ticket",
    objectId: created.id,
    after: {
      tool: plan.tool,
      mode: plan.mode,
      route: plan.llm?.route ?? null,
      mcpCount: plan.mcp?.entries.length ?? 0,
      mcpAuth: plan.mcp?.auth ?? null,
      expiresAt: expiresAt.toISOString(),
    },
  });

  const name = `llmhub-setup-${plan.tool}`;
  const commandSh = [
    "(umask 077",
    "dir=$(mktemp -d)",
    `curl -q -fsSL --max-redirs 0 -X POST -H 'Authorization: Bearer ${ticket}' '${origin}/api/setup/sh' -o "$dir/${name}.sh"`,
    `printf '%s\\n' "$dir/${name}.sh")`,
  ].join(" && ");
  const commandPs1 = [
    `$file = Join-Path $HOME ('${name}-' + [guid]::NewGuid() + '.ps1')`,
    `Invoke-WebRequest -UseBasicParsing -Method Post -Uri '${origin}/api/setup/ps1' -Headers @{ Authorization = 'Bearer ${ticket}' } -MaximumRedirection 0 -OutFile $file -ErrorAction Stop`,
    "$file",
  ].join("; ");
  const scriptSh = renderSetupScript(plan, "sh");
  const scriptPs1 = renderSetupScript(plan, "ps1");

  return {
    ticket,
    expiresAt: expiresAt.toISOString(),
    commandSh,
    commandPs1,
    scriptSh,
    scriptPs1,
  };
}

export async function consumeSetupTicket(rawToken: string): Promise<SetupPlan> {
  if (!isSetupTicket(rawToken)) throw new ApiProblem("SETUP_TICKET_INVALID");
  const tokenHash = digest(rawToken);
  const now = new Date();
  const row = await db.orm.public.SetupTicket.where({ tokenHash })
    .select("id", "userId", "payload", "expiresAt", "consumedAt")
    .include("user", (user) => user.select("blocked", "credentialsSuspendedAt"))
    .first();
  if (!row || row.consumedAt || row.expiresAt <= now) {
    throw new ApiProblem("SETUP_TICKET_INVALID");
  }
  const consumed = await db.orm.public.SetupTicket.where({ id: row.id, consumedAt: null })
    .where((ticket) => ticket.expiresAt.gt(now))
    .updateAndCount({ consumedAt: now });
  if (consumed !== 1) {
    throw new ApiProblem("SETUP_TICKET_INVALID");
  }
  if (!row.user || row.user.blocked || row.user.credentialsSuspendedAt) {
    throw new ApiProblem("SETUP_TICKET_INVALID");
  }
  const opened = open(row.payload);
  if (!opened) throw new ApiProblem("SETUP_TICKET_INVALID");
  let rawPlan: unknown;
  try {
    rawPlan = JSON.parse(opened);
  } catch {
    throw new ApiProblem("SETUP_TICKET_INVALID");
  }
  const parsed = setupPlanSchema.safeParse(rawPlan);
  if (!parsed.success) throw new ApiProblem("SETUP_TICKET_INVALID");
  return parsed.data;
}
