import { listOf, recordOf, sanitizeName, textOf, urlSegment, utf8, withExtension } from "@/lib/rag/sync/files";
import { SyncError, basicAuth, jsonOf } from "@/lib/rag/sync/http";
import { confluenceHtml, htmlDocument } from "@/lib/rag/sync/markup";
import { ATLASSIAN_API } from "@/lib/rag/sync/oauth-providers";
import type { BrowseEntry, ConnectorContext, SyncConnector, SyncItem } from "@/types/knowledge-sync";

const PAGE_SIZE = 100;
const BROWSE_LIMIT = 200;

function cloud(ctx: ConnectorContext): boolean {
  return textOf(ctx.connection.config.flavor) === "cloud";
}

function gatewayRoot(config: Record<string, unknown>): string {
  const cloudId = textOf(config.cloudId);
  return cloudId ? `${ATLASSIAN_API}/${encodeURIComponent(cloudId)}/wiki` : "";
}

export function confluenceApi(config: Record<string, unknown>): string {
  const gateway = gatewayRoot(config);
  if (gateway) return `${gateway}/rest/api`;
  const base = textOf(config.baseUrl).trim().replace(/\/+$/, "");
  if (textOf(config.flavor) !== "cloud") return `${base}/rest/api`;
  return base.endsWith("/wiki") ? `${base}/rest/api` : `${base}/wiki/rest/api`;
}

async function headers(ctx: ConnectorContext): Promise<Record<string, string>> {
  if (ctx.connection.authType === "oauth") return { authorization: `Bearer ${await ctx.accessToken()}`, accept: "application/json" };
  const token = ctx.connection.secret.token ?? "";
  return {
    authorization: cloud(ctx) ? basicAuth(textOf(ctx.connection.config.email), token) : `Bearer ${token}`,
    accept: "application/json",
  };
}

function nextLink(ctx: ConnectorContext, page: Record<string, unknown>): string | null {
  const links = recordOf(page._links);
  const next = textOf(links.next);
  if (!next) return null;
  const api = new URL(confluenceApi(ctx.connection.config));
  const gateway = gatewayRoot(ctx.connection.config);
  const base = gateway || textOf(links.base) || api.origin;
  const url = URL.canParse(next) ? next : `${base.replace(/\/+$/, "")}${next.startsWith("/") ? "" : "/"}${next}`;
  if (!URL.canParse(url) || new URL(url).origin !== api.origin) throw new SyncError("CONNECTION_RESPONSE_INVALID");
  return url;
}

function pageItem(page: Record<string, unknown>): SyncItem | null {
  const id = textOf(page.id);
  if (!id) return null;
  const title = textOf(page.title) || id;
  const name = withExtension(sanitizeName(title), "html");
  const version = recordOf(page.version).number;
  return {
    externalId: id,
    path: name,
    name,
    version: typeof version === "number" ? String(version) : textOf(recordOf(page.version).when),
    size: null,
    contentType: "text/html",
    title,
    ref: {},
  };
}

export const confluenceConnector: SyncConnector = {
  provider: "confluence",
  delta: false,
  minIntervalMs: 0,

  async test(ctx) {
    const user = jsonOf(await ctx.http.request(`${confluenceApi(ctx.connection.config)}/user/current`, { headers: await headers(ctx) }));
    if (textOf(user.type) === "anonymous") throw new SyncError("CONNECTION_REJECTED", 401);
    return {
      account: textOf(user.email) || textOf(user.displayName) || textOf(user.publicName) || textOf(user.username),
      detail: cloud(ctx) ? "cloud" : "datacenter",
    };
  },

  async browse(ctx) {
    const spaces = jsonOf(
      await ctx.http.request(`${confluenceApi(ctx.connection.config)}/space?limit=${BROWSE_LIMIT}`, { headers: await headers(ctx) }),
    );
    return listOf(spaces.results).map((space): BrowseEntry => ({
      id: textOf(space.key),
      name: textOf(space.name) || textOf(space.key),
      kind: "space",
      hint: textOf(space.key),
      config: { spaceKey: textOf(space.key), label: textOf(space.name) },
      browsable: false,
    }));
  },

  async listPage(ctx, source, state) {
    let url: string;
    if (typeof state === "string" && state) {
      url = state;
      if (new URL(url).origin !== new URL(confluenceApi(ctx.connection.config)).origin) throw new SyncError("CONNECTION_RESPONSE_INVALID");
    } else {
      const start = new URL(`${confluenceApi(ctx.connection.config)}/content`);
      start.searchParams.set("spaceKey", textOf(source.spaceKey));
      start.searchParams.set("type", "page");
      start.searchParams.set("status", "current");
      start.searchParams.set("limit", String(PAGE_SIZE));
      start.searchParams.set("expand", "version");
      url = start.toString();
    }
    const page = jsonOf(await ctx.http.request(url, { headers: await headers(ctx) }));
    const items = listOf(page.results)
      .map(pageItem)
      .filter((item): item is SyncItem => item !== null);
    return { items, next: nextLink(ctx, page) };
  },

  async fetch(ctx, _source, item) {
    const url = `${confluenceApi(ctx.connection.config)}/content/${urlSegment(item.externalId)}?expand=body.export_view,body.storage,version`;
    const page = jsonOf(await ctx.http.request(url, { headers: await headers(ctx), maxBytes: ctx.fileBytes }));
    const body = recordOf(page.body);
    const rendered = textOf(recordOf(body.export_view).value);
    const html = confluenceHtml(rendered || textOf(recordOf(body.storage).value));
    const title = textOf(page.title) || item.title;
    return { payload: utf8(htmlDocument(title, html)), filename: item.name, contentType: "text/html", title };
  },
};
