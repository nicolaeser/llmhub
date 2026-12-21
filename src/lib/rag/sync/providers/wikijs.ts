import { listOf, recordOf, sanitizeName, textOf, trimSlashes, utf8, withExtension } from "@/lib/rag/sync/files";
import { SyncError, jsonOf } from "@/lib/rag/sync/http";
import { htmlDocument } from "@/lib/rag/sync/markup";
import type { BrowseEntry, ConnectorContext, SyncConnector, SyncItem } from "@/types/knowledge-sync";

const LIST_LIMIT = 10_000;
const BROWSE_LIMIT = 200;

const LIST_QUERY =
  "query ($limit: Int, $locale: String) { pages { list(limit: $limit, locale: $locale, orderBy: PATH) { id path locale title updatedAt isPublished } } }";
const SINGLE_QUERY = "query ($id: Int!) { pages { single(id: $id) { id path locale title description content render contentType updatedAt } } }";

export function wikiEndpoint(config: Record<string, unknown>): string {
  const base = textOf(config.baseUrl).trim().replace(/\/+$/, "");
  return base.endsWith("/graphql") ? base : `${base}/graphql`;
}

async function graphql(
  ctx: ConnectorContext,
  query: string,
  variables: Record<string, unknown>,
  maxBytes?: number,
): Promise<Record<string, unknown>> {
  const response = await ctx.http.request(wikiEndpoint(ctx.connection.config), {
    method: "POST",
    headers: {
      authorization: `Bearer ${ctx.connection.secret.apiKey ?? ""}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ query, variables }),
    maxBytes,
  });
  const json = jsonOf(response);
  const errors = listOf(json.errors);
  if (errors.length) {
    const message = errors.map((error) => textOf(error.message)).join(" ");
    if (/forbidden|unauthori[sz]ed|not authori[sz]ed|permission/i.test(message)) throw new SyncError("CONNECTION_REJECTED", 403);
    throw new SyncError("CONNECTION_RESPONSE_INVALID", response.status);
  }
  return recordOf(json.data);
}

async function listPages(ctx: ConnectorContext, locale: string, limit: number): Promise<Record<string, unknown>[]> {
  const data = await graphql(ctx, LIST_QUERY, { limit, locale: locale || null }, 32 * 1024 * 1024);
  return listOf(recordOf(data.pages).list);
}

function within(prefix: string, path: string): boolean {
  const base = trimSlashes(prefix);
  return !base || path === base || path.startsWith(`${base}/`);
}

export const wikijsConnector: SyncConnector = {
  provider: "wikijs",
  delta: false,
  minIntervalMs: 0,

  async test(ctx) {
    await listPages(ctx, "", 1);
    return { account: new URL(wikiEndpoint(ctx.connection.config)).host, detail: "" };
  },

  async browse(ctx, location) {
    const locale = location.locale ?? "";
    const prefix = trimSlashes(location.pathPrefix ?? "");
    const pages = await listPages(ctx, locale, LIST_LIMIT);
    const groups = new Map<string, { locale: string; path: string; count: number }>();
    for (const page of pages) {
      const path = trimSlashes(textOf(page.path));
      if (!within(prefix, path) || path === prefix) continue;
      const rest = prefix ? path.slice(prefix.length + 1) : path;
      const head = rest.split("/")[0] ?? "";
      if (!head) continue;
      const full = prefix ? `${prefix}/${head}` : head;
      const key = `${textOf(page.locale)}:${full}`;
      const group = groups.get(key) ?? { locale: textOf(page.locale), path: full, count: 0 };
      group.count += 1;
      groups.set(key, group);
    }
    return [...groups.values()].slice(0, BROWSE_LIMIT).map((group): BrowseEntry => ({
      id: `${group.locale}:${group.path}`,
      name: group.path.split("/").pop() ?? group.path,
      kind: "folder",
      hint: `${group.locale} · ${group.count}`,
      config: { locale: group.locale, pathPrefix: group.path },
      browsable: group.count > 1,
    }));
  },

  async listPage(ctx, source) {
    const prefix = textOf(source.pathPrefix);
    const pages = await listPages(ctx, textOf(source.locale), LIST_LIMIT);
    const items = pages
      .filter((page) => page.isPublished !== false && within(prefix, trimSlashes(textOf(page.path))))
      .map((page): SyncItem => {
        const path = trimSlashes(textOf(page.path));
        const title = textOf(page.title) || path;
        const name = withExtension(sanitizeName(path.split("/").pop() || title), "md");
        return {
          externalId: String(page.id),
          path: `${textOf(page.locale)}/${path}`,
          name,
          version: textOf(page.updatedAt),
          size: null,
          contentType: "text/markdown",
          title,
          ref: {},
        };
      });
    return { items, next: null };
  },

  async fetch(ctx, _source, item) {
    const id = Number(item.externalId);
    if (!Number.isInteger(id)) throw new SyncError("SYNC_NOT_FOUND");
    const page = recordOf(recordOf((await graphql(ctx, SINGLE_QUERY, { id }, ctx.fileBytes)).pages).single);
    if (!textOf(page.path)) throw new SyncError("SYNC_NOT_FOUND");
    const title = textOf(page.title) || item.title;
    if (textOf(page.contentType) === "markdown") {
      const description = textOf(page.description);
      const markdown = `# ${title}\n\n${description ? `${description}\n\n` : ""}${textOf(page.content)}\n`;
      return { payload: utf8(markdown), filename: item.name, contentType: "text/markdown", title };
    }
    const html = htmlDocument(title, textOf(page.render) || textOf(page.content));
    return { payload: utf8(html), filename: item.name.replace(/\.md$/, ".html"), contentType: "text/html", title };
  },
};
