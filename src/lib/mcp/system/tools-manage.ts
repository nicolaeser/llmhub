import "server-only";
import { z } from "zod";
import db from "@/lib/db/prisma";
import { keyVisibleTo, companyOf } from "@/lib/auth/scope";
import { createKey, loadKeysPage, pauseKey, revokeKey, resumeKey, rotateKey, updateKey } from "@/lib/keys/manage";
import { toKeyView } from "@/lib/keys/view";
import { notFound } from "@/lib/management/http";
import { serializeApiKey, serializeBudget, serializeModelAlias } from "@/lib/management/serialize";
import { budgetHolder } from "@/lib/management/structure";
import { managesMcpRules } from "@/lib/mcp/scope";
import { loadMcpServerList, saveMcpAssignments } from "@/lib/mcp/servers";
import { deleteModelGroup, setModelGroupEnabled } from "@/lib/models/groups";
import { addBoost, setBudget } from "@/lib/tenancy/budgets";
import { loadStructure } from "@/lib/tenancy/structure";
import { confirmField, defineTool, idField, listSummary, pageFields, paginate, type SystemTool } from "@/lib/mcp/system/tool-kit";
import {
  apiKeyCreateSchema,
  apiKeyUpdateSchema,
  apiPauseSchema,
  budgetEntitySchema,
  budgetUpdateSchema,
  temporaryBudgetSchema,
} from "@/schemas/management";
import { mcpAssignmentsSchema } from "@/schemas/mcp";
import type { VirtualKeyView } from "@/types/keys";
import type { McpServerView } from "@/types/mcp";

const keyId = idField("API key");

function keyRecord(key: VirtualKeyView) {
  return serializeApiKey({ ...key, key: undefined });
}

async function apiKeyId(id: string): Promise<string> {
  const row = await db.orm.public.VirtualKey.where({ id }).select("id", "kind").first();
  if (!row || row.kind !== "api") throw notFound("key");
  return row.id;
}

async function visibleKey(id: string) {
  const all = (await loadKeysPage()).keys;
  const key = all.find((row) => row.token_id === id && row.kind === "api");
  if (!key) throw notFound("key");
  return key;
}

export const keysListTool = defineTool({
  name: "manage_list_keys",
  area: "manage",
  title: "List API keys",
  description:
    "API keys you may see (all keys in your scope with keys:read-all, otherwise your own): alias, binding, limits, spend, and state. Secrets are never listed.",
  input: z.strictObject({
    search: z.string().trim().max(200).optional().describe("Case-insensitive part of the alias or prefix"),
    org_id: z.string().trim().max(64).optional(),
    blocked: z.boolean().optional(),
    ...pageFields,
  }),
  permissions: ["keys:read"],
  readOnly: true,
  idempotent: true,
  async run(args) {
    const needle = args.search?.toLowerCase() ?? "";
    const rows = (await loadKeysPage()).keys
      .filter((key) => key.kind === "api")
      .filter((key) => !args.org_id || key.org_id === args.org_id)
      .filter((key) => args.blocked === undefined || key.blocked === args.blocked)
      .filter((key) => !needle || key.key_alias.toLowerCase().includes(needle) || key.key_name.toLowerCase().includes(needle))
      .map(keyRecord);
    const page = paginate(rows, args);
    return { summary: listSummary("API keys", page), data: page };
  },
});

export const keyGetTool = defineTool({
  name: "manage_get_key",
  area: "manage",
  title: "Get an API key",
  description: "One API key with its binding, model access, limits, restrictions, and spend. The secret is never returned.",
  input: z.strictObject({ id: keyId }),
  permissions: ["keys:read"],
  readOnly: true,
  idempotent: true,
  async run(args) {
    const key = keyRecord(await visibleKey(args.id));
    return { summary: `API key ${key.alias || key.prefix}.`, data: key };
  },
});

export const keyCreateTool = defineTool({
  name: "manage_create_key",
  area: "manage",
  title: "Create an API key",
  description:
    "Creates an API key bound to you, a person (member_id), or a project (project_id), with optional model, rate, IP, endpoint, time-window, and expiry limits. The secret is returned once in `key`; tell the user to store it.",
  input: apiKeyCreateSchema,
  permissions: ["keys:manage"],
  readOnly: false,
  async run(body) {
    const created = await createKey({
      alias: body.alias,
      projectId: body.project_id ?? "",
      memberId: body.member_id ?? "",
      models: body.models,
      templateIds: body.template_ids,
      rpm: body.rpm_limit,
      tpm: body.tpm_limit,
      maxRequestCost: body.max_request_cost,
      allowedIps: body.allowed_ips,
      allowedEndpoints: body.allowed_endpoints,
      accessWindows: body.access_windows,
      accessTimeZone: body.access_time_zone,
      logContent: body.log_content,
      accountIds: body.account_ids,
      mcpServerIds: body.mcp_server_ids,
      days: body.expires_in_days,
    });
    const data = serializeApiKey(created.key);
    return { summary: `Created API key ${data.alias}. The secret in "key" is shown only once.`, data };
  },
});

export const keyUpdateTool = defineTool({
  name: "manage_update_key",
  area: "manage",
  title: "Update an API key",
  description: "Changes the fields you pass on an API key; omitted fields keep their value. blocked: true stops the key immediately.",
  input: z.strictObject({ id: keyId, ...apiKeyUpdateSchema.shape }),
  permissions: ["keys:manage"],
  readOnly: false,
  idempotent: true,
  async run(body, session) {
    const id = await apiKeyId(body.id);
    const row = await db.orm.public.VirtualKey.where({ id })
      .include("templates", (templates) => templates.select("templateId"))
      .first();
    if (!row || !keyVisibleTo(session, row)) throw notFound("key");
    const current = toKeyView(row);
    const rebinds = body.project_id !== undefined || body.member_id !== undefined;
    const updated = await updateKey({
      id: current.token_id,
      alias: body.alias ?? (current.key_alias || current.key_name),
      projectId: rebinds ? (body.project_id ?? "") : current.project_id,
      memberId: rebinds ? (body.member_id ?? "") : current.member_id,
      models: body.models ?? current.models,
      templateIds: body.template_ids ?? current.templates,
      rpm: body.rpm_limit ?? current.rpm_limit,
      tpm: body.tpm_limit ?? current.tpm_limit,
      maxRequestCost: body.max_request_cost ?? current.max_request_cost,
      allowedIps: body.allowed_ips ?? current.allowed_ips,
      allowedEndpoints: body.allowed_endpoints ?? current.allowed_endpoints,
      accessWindows: body.access_windows ?? current.access_windows,
      accessTimeZone: body.access_time_zone ?? current.access_time_zone,
      logContent: body.log_content ?? current.log_content,
      accountIds: body.account_ids ?? current.account_ids,
      mcpServerIds: body.mcp_server_ids,
      blocked: body.blocked ?? current.blocked,
    });
    const data = keyRecord(updated.key);
    return { summary: `Updated API key ${data.alias || data.prefix}.`, data };
  },
});

export const keyPauseTool = defineTool({
  name: "manage_pause_key",
  area: "manage",
  title: "Pause an API key",
  description: "Pauses an API key for the given hours (0 means until resumed). Requests with the key are refused while it is paused.",
  input: z.strictObject({ id: keyId, ...apiPauseSchema.shape }),
  permissions: ["keys:manage"],
  readOnly: false,
  idempotent: true,
  async run(args) {
    const paused = await pauseKey({ id: await apiKeyId(args.id), hours: args.hours });
    const data = keyRecord(paused.key);
    return { summary: `Paused API key ${data.alias || data.prefix}${data.paused_until ? ` until ${data.paused_until}` : ""}.`, data };
  },
});

export const keyResumeTool = defineTool({
  name: "manage_resume_key",
  area: "manage",
  title: "Resume an API key",
  description: "Ends a pause on an API key.",
  input: z.strictObject({ id: keyId }),
  permissions: ["keys:manage"],
  readOnly: false,
  idempotent: true,
  async run(args) {
    const resumed = await resumeKey(await apiKeyId(args.id));
    const data = keyRecord(resumed.key);
    return { summary: `Resumed API key ${data.alias || data.prefix}.`, data };
  },
});

export const keyRotateTool = defineTool({
  name: "manage_rotate_key",
  area: "manage",
  title: "Rotate an API key secret",
  description:
    "Issues a new secret for an API key. The old secret keeps working for one hour, then stops. The new secret is returned once in `key`.",
  input: z.strictObject({ id: keyId, confirm: confirmField }),
  permissions: ["keys:manage"],
  readOnly: false,
  destructive: true,
  async run(args) {
    const rotated = await rotateKey(await apiKeyId(args.id));
    const data = serializeApiKey(rotated.key);
    return { summary: `Rotated API key ${data.alias || data.prefix}. The new secret in "key" is shown only once.`, data };
  },
});

export const keyRevokeTool = defineTool({
  name: "manage_revoke_key",
  area: "manage",
  title: "Revoke an API key",
  description: "Deletes an API key permanently. Every client using it fails immediately. This cannot be undone.",
  input: z.strictObject({ id: keyId, confirm: confirmField }),
  permissions: ["keys:manage"],
  readOnly: false,
  destructive: true,
  idempotent: true,
  async run(args) {
    const revoked = await revokeKey(await apiKeyId(args.id));
    return { summary: `Revoked API key ${revoked.id}.`, data: { object: "api_key", id: revoked.id, deleted: true } };
  },
});

const budgetFields = budgetUpdateSchema.shape;

export const budgetSetTool = defineTool({
  name: "manage_set_budget",
  area: "manage",
  title: "Set a budget",
  description:
    "Sets the spend limit of a company (org), department (team), project, person (member), console user (user), or API key (key). max_budget 0 removes the limit. budget_duration is hourly, daily, weekly, monthly, an hour count like 5h, or a day count like 30d.",
  input: z.strictObject({ ...budgetEntitySchema.shape, ...budgetFields }),
  permissions: ["tenancy:read", "budgets:manage"],
  readOnly: false,
  idempotent: true,
  async run(args) {
    const { entity_type: kind, entity_id: id, ...rest } = args;
    const body = budgetUpdateSchema.parse(rest);
    const holder = budgetHolder(await loadStructure(), kind, id);
    const updated = await setBudget({
      kind,
      id,
      maxBudget: body.max_budget,
      budgetDuration: body.budget_duration ?? holder.budget.budgetDuration,
      budgetMode: body.budget_mode,
      overrunPct: body.overrun_percent,
    });
    const data = serializeBudget(kind, { id, alias: holder.alias, budget: updated.budget });
    return { summary: `Budget of ${kind} ${holder.alias} is now ${data.max_budget}.`, data };
  },
});

export const budgetBoostTool = defineTool({
  name: "manage_add_temporary_budget",
  area: "manage",
  title: "Add a temporary budget",
  description: "Adds a temporary top-up to a budget for the given hours (default 24).",
  input: z.strictObject({ ...budgetEntitySchema.shape, ...temporaryBudgetSchema.shape }),
  permissions: ["tenancy:read", "budgets:manage"],
  readOnly: false,
  async run(args) {
    const holder = budgetHolder(await loadStructure(), args.entity_type, args.entity_id);
    const updated = await addBoost({ kind: args.entity_type, id: args.entity_id, amount: args.amount, hours: args.hours });
    const data = serializeBudget(args.entity_type, { id: args.entity_id, alias: holder.alias, budget: updated.budget });
    return { summary: `Added ${args.amount} for ${args.hours} hours to ${args.entity_type} ${holder.alias}.`, data };
  },
});

const modelAliasField = z.string().trim().min(1).max(200).describe("Model alias");

export const modelEnableTool = defineTool({
  name: "manage_set_model_enabled",
  area: "manage",
  title: "Enable or disable a model",
  description: "Turns a model alias on or off for every caller. Requests to a disabled model fail.",
  input: z.strictObject({ alias: modelAliasField, enabled: z.boolean() }),
  permissions: ["models:manage"],
  platformOnly: true,
  readOnly: false,
  idempotent: true,
  async run(args) {
    const data = serializeModelAlias(await setModelGroupEnabled({ alias: args.alias, enabled: args.enabled }));
    return { summary: `Model ${data.alias} is ${data.enabled ? "enabled" : "disabled"}.`, data };
  },
});

export const modelDeleteTool = defineTool({
  name: "manage_delete_model",
  area: "manage",
  title: "Delete a model",
  description: "Deletes a model alias with its deployments. Callers using the alias fail afterwards. This cannot be undone.",
  input: z.strictObject({ alias: modelAliasField, confirm: confirmField }),
  permissions: ["models:manage"],
  platformOnly: true,
  readOnly: false,
  destructive: true,
  idempotent: true,
  async run(args) {
    await deleteModelGroup(args.alias);
    return { summary: `Deleted model ${args.alias}.`, data: { object: "model_alias", alias: args.alias, deleted: true } };
  },
});

function serverRecord(server: McpServerView) {
  return {
    id: server.id,
    name: server.name,
    description: server.description,
    kind: server.kind,
    enabled: server.enabled,
    status: server.status,
    default_access: server.defaultAccess,
    tool_count: server.tools.length,
    instances: { total: server.instanceCount.total, enabled: server.instanceCount.enabled, failing: server.instanceCount.failing },
    assignments: server.assignments.map((row) => ({
      scope: row.scope,
      id: row.id,
      label: row.label,
      access: row.access,
      extra_tools: row.extraTools,
      blocked_tools: row.blockedTools,
    })),
  };
}

export const mcpServersTool = defineTool({
  name: "manage_list_mcp_servers",
  area: "manage",
  title: "List MCP servers and assignments",
  description:
    "MCP servers visible in your scope with status, default access, tool count, instance counts (platform instances plus those of your company), and who they are assigned to. Credentials are never returned.",
  input: z.strictObject({ ...pageFields }),
  permissions: ["mcp:read"],
  readOnly: true,
  idempotent: true,
  async run(args) {
    const { servers } = await loadMcpServerList();
    const page = paginate(servers.map(serverRecord), args);
    return { summary: listSummary("MCP servers", page), data: page };
  },
});

export const mcpAssignTool = defineTool({
  name: "manage_set_mcp_assignments",
  area: "manage",
  title: "Replace MCP server assignments",
  description:
    "Replaces who may use an MCP server: assignments to companies, departments, projects, people, or keys with an access level (inherit, none, read, write, all) plus extra or blocked tools. Company callers only replace the rows inside their company and cannot change defaultAccess. Read the current rows with manage_list_mcp_servers first, because rows you leave out are removed.",
  input: z.strictObject({ ...mcpAssignmentsSchema.shape, confirm: confirmField }),
  permissions: [],
  allowed: (session) => managesMcpRules(session, companyOf(session)),
  readOnly: false,
  destructive: true,
  idempotent: true,
  async run(args) {
    const { server } = await saveMcpAssignments({ serverId: args.serverId, defaultAccess: args.defaultAccess, assignments: args.assignments });
    const data = serverRecord(server);
    return { summary: `MCP server ${data.name} now has ${data.assignments.length} assignments.`, data };
  },
});

export const MANAGE_TOOLS: readonly SystemTool[] = [
  keysListTool,
  keyGetTool,
  keyCreateTool,
  keyUpdateTool,
  keyPauseTool,
  keyResumeTool,
  keyRotateTool,
  keyRevokeTool,
  budgetSetTool,
  budgetBoostTool,
  modelEnableTool,
  modelDeleteTool,
  mcpServersTool,
  mcpAssignTool,
];
