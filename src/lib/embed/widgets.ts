import "server-only";
import db from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { AuthError } from "@/lib/auth/errors";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { companyOf } from "@/lib/auth/scope";
import { allowedMetrics, EMBED_METRIC_SPECS, metricAllowed, normalizeConfig, targetRequired } from "@/lib/embed/catalog";
import { normalizeOrigins } from "@/lib/embed/origins";
import { embedUrl, newEmbedToken } from "@/lib/embed/tokens";
import { env } from "@/lib/env";
import { reportsLimits } from "@/lib/gateway/upstreams/provider-kinds";
import { requireConsoleUser } from "@/lib/oauth/actor";
import {
  EMBED_MAX_DAYS,
  embedWidgetEnabledSchema,
  embedWidgetInputSchema,
  embedWidgetRefSchema,
  embedWidgetUpdateSchema,
} from "@/schemas/embed";
import type { Row } from "@/lib/db/types";
import type { AuthenticatedSession } from "@/types/auth";
import type { ScopeKind } from "@/types/console";
import type {
  EmbedConfig,
  EmbedLocale,
  EmbedMetric,
  EmbedPeriod,
  EmbedSize,
  EmbedTargetOption,
  EmbedTheme,
  EmbedVisual,
  EmbedWidgetInput,
  EmbedWidgetIssued,
  EmbedWidgetsPayload,
  EmbedWidgetView,
} from "@/types/embed";
import { EMBED_LOCALES, EMBED_METRICS, EMBED_PERIODS, EMBED_SIZES, EMBED_THEMES, EMBED_VISUALS } from "@/types/embed";

export const EMBED_WIDGETS_PER_USER = 50;
const DAY_MS = 86_400_000;
const AUDIT_OBJECT = "embed_widget";

type WidgetRow = Row<"EmbedWidget">;

function oneOf<T extends string>(list: readonly T[], value: string, fallback: T): T {
  return (list as readonly string[]).includes(value) ? (value as T) : fallback;
}

export function originsOf(row: Pick<WidgetRow, "origins">): string[] {
  return (row.origins ?? []).filter((origin): origin is string => typeof origin === "string");
}

export function widgetConfig(row: WidgetRow): EmbedConfig | null {
  const metric = (EMBED_METRICS as readonly string[]).includes(row.metric) ? (row.metric as EmbedMetric) : null;
  if (!metric) return null;
  return {
    metric,
    period: oneOf<EmbedPeriod>(EMBED_PERIODS, row.period, "today"),
    target: row.target ?? null,
    title: row.title,
    theme: oneOf<EmbedTheme>(EMBED_THEMES, row.theme, "auto"),
    transparent: row.transparent,
    locale: oneOf<EmbedLocale>(EMBED_LOCALES, row.locale, "auto"),
    size: oneOf<EmbedSize>(EMBED_SIZES, row.size, "compact"),
    visual: oneOf<EmbedVisual>(EMBED_VISUALS, row.visual, "none"),
  };
}

function scopeOf(session: AuthenticatedSession): ScopeKind {
  return companyOf(session) ? "company" : "platform";
}

function oversees(session: AuthenticatedSession): boolean {
  return scopeOf(session) === "platform" && hasPerm(session.permissions, PERMISSIONS.SETTINGS_MANAGE);
}

function appOrigin(): string {
  return new URL(env.NEXT_PUBLIC_APP_URL).origin;
}

function auditView(row: WidgetRow) {
  return {
    metric: row.metric,
    period: row.period,
    target: row.target,
    orgId: row.orgId,
    title: row.title,
    visual: row.visual,
    origins: originsOf(row),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    enabled: row.enabled,
    createdById: row.createdById,
  };
}

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

function toView(row: WidgetRow & { createdBy: { username: string } | null }, session: AuthenticatedSession): EmbedWidgetView | null {
  const config = widgetConfig(row);
  if (!config) return null;
  return {
    ...config,
    id: row.id,
    origins: originsOf(row),
    expiresAt: iso(row.expiresAt),
    enabled: row.enabled,
    orgId: row.orgId,
    createdById: row.createdById,
    createdBy: row.createdBy?.username ?? null,
    own: row.createdById === session.user.id,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    rotatedAt: iso(row.rotatedAt),
    lastViewedAt: iso(row.lastViewedAt),
  };
}

async function targetOptions(session: AuthenticatedSession): Promise<EmbedWidgetsPayload["targets"]> {
  const platform = scopeOf(session) === "platform";
  const [companies, accounts] = await Promise.all([
    platform && hasPerm(session.permissions, PERMISSIONS.TENANCY_READ)
      ? db.orm.public.Organization.select("id", "alias")
          .orderBy((row) => row.alias.asc())
          .all()
      : [],
    platform && hasPerm(session.permissions, PERMISSIONS.PROVIDERS_READ)
      ? db.orm.public.ProviderConnection.select("id", "name", "kind")
          .orderBy((row) => row.name.asc())
          .all()
      : [],
  ]);
  return {
    company: companies.map((row): EmbedTargetOption => ({ id: row.id, label: row.alias })),
    account: accounts.filter((row) => reportsLimits(row.kind)).map((row): EmbedTargetOption => ({ id: row.id, label: row.name })),
  };
}

async function payloadFor(session: AuthenticatedSession): Promise<EmbedWidgetsPayload> {
  const scope = scopeOf(session);
  const company = companyOf(session);
  const all = oversees(session);
  const query = all
    ? db.orm.public.EmbedWidget.where((row) => row.id.isNotNull())
    : db.orm.public.EmbedWidget.where({ createdById: session.user.id, orgId: company });
  const [rows, targets] = await Promise.all([
    query
      .include("createdBy", (user) => user.select("username"))
      .orderBy((row) => row.createdAt.desc())
      .all(),
    targetOptions(session),
  ]);
  return {
    scope,
    widgets: rows.flatMap((row) => {
      const view = toView(row, session);
      return view ? [view] : [];
    }),
    metrics: allowedMetrics(session.permissions, scope),
    targets,
    oversees: all,
  };
}

export function mayEmbed(session: AuthenticatedSession): boolean {
  return allowedMetrics(session.permissions, scopeOf(session)).length > 0 || oversees(session);
}

async function requireEmbedder(): Promise<AuthenticatedSession> {
  const session = await requireConsoleUser();
  if (!mayEmbed(session)) throw new AuthError("FORBIDDEN");
  return session;
}

export async function loadEmbedWidgets(): Promise<EmbedWidgetsPayload> {
  return payloadFor(await requireEmbedder());
}

async function checkTarget(config: EmbedConfig, scope: ScopeKind): Promise<void> {
  if (!targetRequired(config.metric, scope)) return;
  if (!config.target) throw new Error("EMBED_TARGET_REQUIRED");
  const kind = EMBED_METRIC_SPECS[config.metric].target;
  if (kind === "company") {
    const found = await db.orm.public.Organization.where({ id: config.target }).select("id").first();
    if (!found) throw new Error("EMBED_TARGET_REQUIRED");
    return;
  }
  const provider = await db.orm.public.ProviderConnection.where({ id: config.target }).select("kind").first();
  if (!provider || !reportsLimits(provider.kind)) throw new Error("EMBED_TARGET_REQUIRED");
}

async function validatedInput(session: AuthenticatedSession, input: EmbedWidgetInput, now: number) {
  const scope = scopeOf(session);
  const config = normalizeConfig(input, scope);
  if (!metricAllowed(config.metric, session.permissions, scope)) throw new AuthError("FORBIDDEN");
  await checkTarget(config, scope);
  const { origins, invalid } = normalizeOrigins(input.origins);
  if (invalid.length) throw new Error("EMBED_ORIGIN_INVALID");
  const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
  if (expiresAt && (expiresAt.getTime() <= now || expiresAt.getTime() > now + EMBED_MAX_DAYS * DAY_MS)) {
    throw new Error("EMBED_EXPIRY_INVALID");
  }
  return {
    metric: config.metric,
    period: config.period,
    target: config.target,
    title: config.title,
    theme: config.theme,
    transparent: config.transparent,
    locale: config.locale,
    size: config.size,
    visual: config.visual,
    origins,
    expiresAt,
  };
}

function parse<T>(schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false } }, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new Error("VALIDATION");
  return parsed.data;
}

async function ownWidget(session: AuthenticatedSession, id: string): Promise<WidgetRow> {
  const row = await db.orm.public.EmbedWidget.where({ id, createdById: session.user.id, orgId: companyOf(session) }).first();
  if (!row) throw new Error("NOT_FOUND");
  return row;
}

async function managedWidget(session: AuthenticatedSession, id: string): Promise<WidgetRow> {
  if (!oversees(session)) return ownWidget(session, id);
  const row = await db.orm.public.EmbedWidget.where({ id }).first();
  if (!row) throw new Error("NOT_FOUND");
  return row;
}

export async function createEmbedWidget(input: unknown): Promise<EmbedWidgetIssued> {
  const session = await requireEmbedder();
  const data = parse(embedWidgetInputSchema, input);
  const now = Date.now();
  const fields = await validatedInput(session, data, now);
  const count = await db.orm.public.EmbedWidget.where({ createdById: session.user.id }).aggregate((aggregate) => ({
    widgets: aggregate.count(),
  }));
  if (count.widgets >= EMBED_WIDGETS_PER_USER) throw new Error("EMBED_LIMIT_REACHED");
  const { token, hash } = newEmbedToken();
  const row = await db.orm.public.EmbedWidget.create({
    ...fields,
    tokenHash: hash,
    orgId: companyOf(session),
    createdById: session.user.id,
    createdAt: new Date(now),
    updatedAt: new Date(now),
  });
  await writeAudit({
    actor: session.user.id,
    action: "embed_widget.create",
    objectType: AUDIT_OBJECT,
    objectId: row.id,
    after: auditView(row),
  });
  return { payload: await payloadFor(session), id: row.id, url: embedUrl(appOrigin(), token) };
}

export async function updateEmbedWidget(input: unknown): Promise<EmbedWidgetsPayload> {
  const session = await requireEmbedder();
  const { id, ...data } = parse(embedWidgetUpdateSchema, input);
  const before = await ownWidget(session, id);
  const fields = await validatedInput(session, data, Date.now());
  const row = await db.orm.public.EmbedWidget.where({ id: before.id }).update({ ...fields, updatedAt: new Date() });
  if (!row) throw new Error("NOT_FOUND");
  await writeAudit({
    actor: session.user.id,
    action: "embed_widget.update",
    objectType: AUDIT_OBJECT,
    objectId: before.id,
    before: auditView(before),
    after: auditView(row),
  });
  return payloadFor(session);
}

export async function rotateEmbedWidget(input: unknown): Promise<EmbedWidgetIssued> {
  const session = await requireEmbedder();
  const { id } = parse(embedWidgetRefSchema, input);
  const before = await ownWidget(session, id);
  const { token, hash } = newEmbedToken();
  const now = new Date();
  const row = await db.orm.public.EmbedWidget.where({ id: before.id }).update({ tokenHash: hash, rotatedAt: now, updatedAt: now });
  if (!row) throw new Error("NOT_FOUND");
  await writeAudit({
    actor: session.user.id,
    action: "embed_widget.rotate",
    objectType: AUDIT_OBJECT,
    objectId: before.id,
    after: { rotatedAt: now.toISOString() },
  });
  return { payload: await payloadFor(session), id: row.id, url: embedUrl(appOrigin(), token) };
}

export async function setEmbedWidgetEnabled(input: unknown): Promise<EmbedWidgetsPayload> {
  const session = await requireEmbedder();
  const { id, enabled } = parse(embedWidgetEnabledSchema, input);
  const before = await managedWidget(session, id);
  if (enabled && before.createdById !== session.user.id) throw new AuthError("FORBIDDEN");
  const row = await db.orm.public.EmbedWidget.where({ id: before.id }).update({ enabled, updatedAt: new Date() });
  if (!row) throw new Error("NOT_FOUND");
  await writeAudit({
    actor: session.user.id,
    action: "embed_widget.enabled",
    objectType: AUDIT_OBJECT,
    objectId: before.id,
    before: { enabled: before.enabled },
    after: { enabled },
  });
  return payloadFor(session);
}

export async function deleteEmbedWidget(input: unknown): Promise<EmbedWidgetsPayload> {
  const session = await requireEmbedder();
  const { id } = parse(embedWidgetRefSchema, input);
  const before = await managedWidget(session, id);
  await db.orm.public.EmbedWidget.where({ id: before.id }).deleteAndCount();
  await writeAudit({
    actor: session.user.id,
    action: "embed_widget.delete",
    objectType: AUDIT_OBJECT,
    objectId: before.id,
    before: auditView(before),
  });
  return payloadFor(session);
}
