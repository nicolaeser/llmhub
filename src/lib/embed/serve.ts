import "server-only";
import { randomBytes } from "node:crypto";
import db from "@/lib/db/prisma";
import { requireSession } from "@/lib/auth/guards";
import { companyOf } from "@/lib/auth/scope";
import { allowedMetrics, normalizeConfig } from "@/lib/embed/catalog";
import { embedDocument, embedPayload } from "@/lib/embed/document";
import { EMBED_POLL_SECONDS, embedHeaders } from "@/lib/embed/headers";
import { embedSnapshot, readMetric } from "@/lib/embed/snapshot";
import { EMBED_PATH, embedTokenHash, isEmbedToken, sameTokenHash } from "@/lib/embed/tokens";
import { acceptedLocale, embedCopy } from "@/lib/embed/view";
import { originsOf, widgetConfig } from "@/lib/embed/widgets";
import { clientBucket, clientIp } from "@/lib/http/client-ip";
import { errorFields, writeLogLine } from "@/lib/logging/format";
import { allowRequest } from "@/lib/rate-limit/window";
import { embedPreviewSchema } from "@/schemas/embed";
import type { AppLocale } from "@/i18n/locale-cookie";
import type { Row } from "@/lib/db/types";
import type { EmbedConfig, EmbedSnapshot } from "@/types/embed";

export const EMBED_RATE_WINDOW_MS = 60_000;
export const EMBED_CLIENT_LIMIT = 120;
export const EMBED_TOKEN_LIMIT = 600;
export const EMBED_PREVIEW_LIMIT = 60;
const VIEW_TOUCH_MS = 10 * 60_000;
const MAX_TOUCHED = 5_000;

const touched = new Map<string, number>();

type ServeKind = "document" | "data";

function missing(): Response {
  return new Response("Not found", { status: 404, headers: embedHeaders({ kind: "missing" }) });
}

function limited(): Response {
  return new Response("Too many requests", {
    status: 429,
    headers: embedHeaders({ kind: "limited", retryAfter: Math.ceil(EMBED_RATE_WINDOW_MS / 1000) }),
  });
}

function newNonce(): string {
  return randomBytes(16).toString("base64url");
}

export async function findEmbedWidget(token: string, now: Date): Promise<Row<"EmbedWidget"> | null> {
  if (!isEmbedToken(token)) return null;
  const hash = embedTokenHash(token);
  const row = await db.orm.public.EmbedWidget.where({ tokenHash: hash }).first();
  if (!row || !sameTokenHash(row.tokenHash, hash)) return null;
  if (!row.enabled) return null;
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return null;
  return row;
}

function touchViewed(id: string, now: Date): void {
  const last = touched.get(id) ?? 0;
  if (now.getTime() - last < VIEW_TOUCH_MS) return;
  if (touched.size >= MAX_TOUCHED) touched.clear();
  touched.set(id, now.getTime());
  const cutoff = new Date(now.getTime() - VIEW_TOUCH_MS);
  void db.orm.public.EmbedWidget.where({ id })
    .where((row, { fns }) => fns.or(row.lastViewedAt.isNull(), row.lastViewedAt.lt(cutoff)))
    .select("id")
    .update({ lastViewedAt: now })
    .catch(() => undefined);
}

async function allowed(req: Request, token: string): Promise<boolean> {
  const bucket = clientBucket(clientIp(req.headers));
  if (!(await allowRequest(`embed:client:${bucket}`, EMBED_CLIENT_LIMIT, EMBED_RATE_WINDOW_MS))) return false;
  const tokenKey = isEmbedToken(token) ? embedTokenHash(token) : "malformed";
  return allowRequest(`embed:token:${tokenKey}`, EMBED_TOKEN_LIMIT, EMBED_RATE_WINDOW_MS);
}

function localeFor(config: EmbedConfig, req: Request): AppLocale {
  return config.locale === "auto" ? acceptedLocale(req.headers.get("accept-language")) : config.locale;
}

async function safeSnapshot(load: () => Promise<EmbedSnapshot>, now: number): Promise<EmbedSnapshot> {
  try {
    return await load();
  } catch (err) {
    writeLogLine("error", "embed.snapshot_failed", errorFields(err));
    return { state: "unavailable", at: now };
  }
}

export async function serveEmbed(req: Request, token: string, kind: ServeKind): Promise<Response> {
  if (!(await allowed(req, token))) return limited();
  const now = new Date();
  const row = await findEmbedWidget(token, now);
  const config = row ? widgetConfig(row) : null;
  if (!row || !config) return missing();
  const snapshot = await safeSnapshot(
    () =>
      embedSnapshot(
        {
          id: row.id,
          metric: config.metric,
          period: config.period,
          target: config.target,
          orgId: row.orgId,
          createdById: row.createdById,
          updatedAt: row.updatedAt,
        },
        now.getTime(),
      ),
    now.getTime(),
  );
  const copy = await embedCopy(localeFor(config, req));
  const view = copy.view(config, snapshot, now.getTime());
  touchViewed(row.id, now);
  if (kind === "data") {
    return new Response(JSON.stringify(embedPayload(view, config, copy.locale)), { status: 200, headers: embedHeaders({ kind: "data" }) });
  }
  const nonce = newNonce();
  const html = embedDocument({
    config,
    view,
    locale: copy.locale,
    nonce,
    dataUrl: `${EMBED_PATH}/${token}/data`,
    pollMs: EMBED_POLL_SECONDS * 1000,
    gone: copy.unavailable,
  });
  return new Response(html, { status: 200, headers: embedHeaders({ kind: "document", nonce, origins: originsOf(row) }) });
}

function previewInput(url: URL): unknown {
  const read = (name: string) => url.searchParams.get(name);
  return {
    metric: read("metric"),
    period: read("period") ?? "today",
    target: read("target") || null,
    title: read("title") ?? "",
    theme: read("theme") ?? "auto",
    transparent: read("transparent") === "1",
    locale: read("locale") ?? "auto",
    size: read("size") ?? "compact",
    visual: read("visual") ?? "none",
  };
}

export async function serveEmbedPreview(req: Request): Promise<Response> {
  let session;
  try {
    session = await requireSession();
  } catch {
    return new Response("Unauthorized", { status: 401, headers: embedHeaders({ kind: "missing" }) });
  }
  if (!allowedMetrics(session.permissions, companyOf(session) ? "company" : "platform").length) {
    return new Response("Forbidden", { status: 403, headers: embedHeaders({ kind: "missing" }) });
  }
  const parsed = embedPreviewSchema.safeParse(previewInput(new URL(req.url)));
  if (!parsed.success) return missing();
  if (!(await allowRequest(`embed:preview:${session.user.id}`, EMBED_PREVIEW_LIMIT, EMBED_RATE_WINDOW_MS))) return limited();
  const config = normalizeConfig(parsed.data, companyOf(session) ? "company" : "platform");
  const now = Date.now();
  const snapshot = await safeSnapshot(async (): Promise<EmbedSnapshot> => {
    const reading = await readMetric(session, config, new Date(now));
    return reading ? { state: "ok", at: now, reading } : { state: "unavailable", at: now };
  }, now);
  const copy = await embedCopy(localeFor(config, req));
  const nonce = newNonce();
  const html = embedDocument({
    config,
    view: copy.view(config, snapshot, now),
    locale: copy.locale,
    nonce,
    dataUrl: null,
    pollMs: EMBED_POLL_SECONDS * 1000,
    gone: copy.unavailable,
  });
  return new Response(html, { status: 200, headers: embedHeaders({ kind: "preview", nonce }) });
}
