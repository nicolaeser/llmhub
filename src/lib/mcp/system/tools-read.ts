import "server-only";
import { z } from "zod";
import { loadLogs } from "@/lib/gateway/request-logs/explorer";
import {
  serializeAuditLog,
  serializeBudget,
  serializeModelAlias,
  serializeProvider,
  serializeRequestLog,
  serializeUsage,
} from "@/lib/management/serialize";
import { budgetHolders } from "@/lib/management/structure";
import { loadModels } from "@/lib/models/groups";
import { loadProviders, loadSubscriptionLimits } from "@/lib/providers/connections";
import { loadStructure } from "@/lib/tenancy/structure";
import { loadUsage } from "@/lib/usage/dashboard";
import { defineTool, listSummary, pageFields, paginate, type SystemTool } from "@/lib/mcp/system/tool-kit";
import type { JsonMap } from "@/types/gateway";

const TOP_ROWS = 20;
const CHARGEBACK_ROWS = 50;
const LOG_PAGE_LIMIT = 100_000;

const filterText = z.string().trim().max(200).optional();
const isoTime = z.iso.datetime({ offset: true }).optional();

function top<T>(rows: readonly T[] | undefined, limit = TOP_ROWS): T[] {
  return (rows ?? []).slice(0, limit);
}

function logPage(cursor: string | undefined): number {
  return Math.min(LOG_PAGE_LIMIT, Math.max(1, Number(cursor ?? 1) || 1));
}

function logList(what: string, items: JsonMap[], page: number, pageSize: number, total: number) {
  const next = page * pageSize < total ? String(page + 1) : null;
  return {
    summary: `${items.length} of ${total} ${what} on page ${page}${next ? `, more with cursor ${next}` : ""}.`,
    data: { items, total, page, next_cursor: next },
  };
}

const logPageFields = {
  cursor: z
    .string()
    .regex(/^\d{1,6}$/)
    .optional()
    .describe("Page number from next_cursor; starts at 1"),
  limit: z.number().int().min(10).max(100).default(25),
};

export const usageSummaryTool = defineTool({
  name: "usage_get_summary",
  area: "usage",
  title: "Get usage and spend",
  description:
    "Spend, tokens, requests, errors, latency, and cache totals for the last N days within your scope, with the top 20 rows per model, company, department, project, person, key, and console user. Filters narrow the result.",
  input: z.strictObject({
    days: z.number().int().min(1).max(366).default(14),
    model: filterText,
    org_id: filterText,
    team_id: filterText,
    project_id: filterText,
    member_id: filterText,
    key_id: filterText,
    user_id: filterText,
  }),
  permissions: ["spend:read"],
  readOnly: true,
  idempotent: true,
  async run(args) {
    const usage = serializeUsage(
      await loadUsage({
        days: args.days,
        model: args.model,
        orgId: args.org_id,
        teamId: args.team_id,
        projectId: args.project_id,
        memberId: args.member_id,
        keyId: args.key_id,
        userId: args.user_id,
      }),
    );
    const data = {
      ...usage,
      by_model: top(usage.by_model),
      by_team: top(usage.by_team),
      by_org: top(usage.by_org),
      by_project: top(usage.by_project),
      by_member: top(usage.by_member),
      by_key: top(usage.by_key),
      by_user: top(usage.by_user),
      chargeback: top(usage.chargeback, CHARGEBACK_ROWS),
    };
    return {
      summary: `${usage.totals.requests} requests, spend ${usage.totals.spend} over ${usage.days} days.`,
      data,
    };
  },
});

export const budgetsListTool = defineTool({
  name: "usage_list_budgets",
  area: "usage",
  title: "List budgets",
  description:
    "Budgets of companies, departments, projects, people, console users, and API keys within your scope: limit, spend, period, mode, temporary top-ups, and projection.",
  input: z.strictObject({
    entity_type: z.enum(["org", "team", "project", "member", "user", "key"]).optional(),
    only_limited: z.boolean().default(false).describe("Only entries with a budget limit"),
    ...pageFields,
  }),
  permissions: ["tenancy:read"],
  readOnly: true,
  idempotent: true,
  async run(args) {
    const structure = await loadStructure();
    const rows = budgetHolders(structure)
      .filter((holder) => !args.entity_type || holder.kind === args.entity_type)
      .filter((holder) => !args.only_limited || holder.budget.maxBudget > 0)
      .map((holder) => serializeBudget(holder.kind, holder));
    const page = paginate(rows, args);
    return { summary: listSummary("budgets", page), data: { ...page, alert_thresholds: structure.thresholds } };
  },
});

export const accountLimitsTool = defineTool({
  name: "usage_list_account_limits",
  area: "usage",
  title: "List subscription account limits",
  description:
    "Subscription accounts (signed-in provider accounts) with their plan, usage windows, credits, and the last limit check. Reads stored snapshots and never refreshes them.",
  input: z.strictObject({ ...pageFields }),
  permissions: ["providers:read"],
  platformOnly: true,
  readOnly: true,
  idempotent: true,
  async run(args) {
    const [{ items }, { connected }] = await Promise.all([loadSubscriptionLimits(), loadProviders()]);
    const providers = new Map(connected.map((provider) => [provider.id, provider]));
    const rows = items.flatMap((item) => {
      const provider = providers.get(item.id);
      if (!provider) return [];
      return [
        {
          provider_id: item.id,
          name: provider.name,
          kind: provider.kind,
          enabled: provider.enabled,
          sign_in_status: provider.signIn?.status ?? null,
          plan: item.limits?.plan ?? null,
          windows: item.limits?.windows ?? [],
          credits: item.limits?.credits ?? null,
          extra_usage: item.limits?.extraUsage ?? null,
          error: item.error || null,
          checked_at: item.checkedAt,
        },
      ];
    });
    const page = paginate(rows, args);
    return { summary: listSummary("subscription accounts", page), data: page };
  },
});

export const modelsListTool = defineTool({
  name: "catalog_list_models",
  area: "catalog",
  title: "List models",
  description: "Model aliases with routing strategy, prices, and deployments. Filter by name or enabled state.",
  input: z.strictObject({
    search: z.string().trim().max(200).optional().describe("Case-insensitive part of the alias or display name"),
    enabled: z.boolean().optional(),
    ...pageFields,
  }),
  permissions: ["models:read"],
  platformOnly: true,
  readOnly: true,
  idempotent: true,
  async run(args) {
    const { groups } = await loadModels();
    const needle = args.search?.toLowerCase() ?? "";
    const rows = groups
      .filter((group) => args.enabled === undefined || group.enabled === args.enabled)
      .filter((group) => !needle || group.alias.toLowerCase().includes(needle) || group.displayName.toLowerCase().includes(needle))
      .map(serializeModelAlias);
    const page = paginate(rows, args);
    return { summary: listSummary("models", page), data: page };
  },
});

export const providersListTool = defineTool({
  name: "catalog_list_providers",
  area: "catalog",
  title: "List providers and status",
  description:
    "Provider connections and subscription accounts with kind, enabled state, sign-in status, concurrency, assignments, and model count. Credentials are never returned.",
  input: z.strictObject({ ...pageFields }),
  permissions: ["providers:read"],
  platformOnly: true,
  readOnly: true,
  idempotent: true,
  async run(args) {
    const { connected } = await loadProviders();
    const rows = connected.map((provider) => {
      const { models, ...rest } = serializeProvider(provider);
      return { ...rest, model_count: models.length };
    });
    const page = paginate(rows, args);
    return { summary: listSummary("providers", page), data: page };
  },
});

export const requestLogsTool = defineTool({
  name: "catalog_list_request_logs",
  area: "catalog",
  title: "List request logs",
  description:
    "Request log metadata within your scope, newest first: endpoint, model, status, latency, tokens, cost, labels, and guardrail results. Prompts and responses are never returned; has_content only says whether content was stored.",
  input: z.strictObject({
    model: filterText,
    requested_model: filterText,
    endpoint: filterText,
    key_id: filterText,
    user_id: filterText,
    session: z.string().trim().max(512).optional(),
    status: z.number().int().min(100).max(599).optional(),
    from: isoTime,
    to: isoTime,
    ...logPageFields,
  }),
  permissions: ["spend:read"],
  readOnly: true,
  idempotent: true,
  async run(args) {
    const page = logPage(args.cursor);
    const logs = await loadLogs({
      page,
      pageSize: args.limit,
      filters: {
        model: args.model ?? "",
        requestedModel: args.requested_model ?? "",
        endpoint: args.endpoint ?? "",
        keyId: args.key_id ?? "",
        userId: args.user_id ?? "",
        label: "",
        session: args.session ?? "",
        status: args.status === undefined ? "" : String(args.status),
        from: args.from,
        to: args.to,
      },
    });
    return logList("requests", logs.requests.map(serializeRequestLog), logs.page, logs.pageSize, logs.requestTotal);
  },
});

export const auditLogsTool = defineTool({
  name: "catalog_list_audit_logs",
  area: "catalog",
  title: "List audit logs",
  description: "Console audit trail, newest first: actor, action, object, and the before and after values.",
  input: z.strictObject({ from: isoTime, to: isoTime, ...logPageFields }),
  permissions: ["spend:read", "spend:read-all"],
  platformOnly: true,
  readOnly: true,
  idempotent: true,
  async run(args) {
    const page = logPage(args.cursor);
    const logs = await loadLogs({ page, pageSize: args.limit, filters: { from: args.from, to: args.to } });
    return logList("audit entries", logs.audit.map(serializeAuditLog), logs.page, logs.pageSize, logs.auditTotal);
  },
});

export const READ_TOOLS: readonly SystemTool[] = [
  usageSummaryTool,
  budgetsListTool,
  accountLimitsTool,
  modelsListTool,
  providersListTool,
  requestLogsTool,
  auditLogsTool,
];
