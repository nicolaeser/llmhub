import { listOf, recordOf, sanitizeName, stringsOf, textOf, urlSegment, utf8, withExtension } from "@/lib/rag/sync/files";
import { SyncError, jsonOf } from "@/lib/rag/sync/http";
import { notionMarkdown, type NotionBlock } from "@/lib/rag/sync/markup";
import type { BrowseEntry, ConnectorContext, SyncConnector, SyncItem, SyncPage } from "@/types/knowledge-sync";

export const NOTION_API = "https://api.notion.com/v1";
export const NOTION_VERSION = "2022-06-28";
export const NOTION_INTERVAL_MS = 350;
const PAGE_SIZE = 100;
const BROWSE_LIMIT = 50;
const MAX_DEPTH = 4;
const MAX_BLOCKS = 1500;
const MAX_PAGES = 5000;

async function headers(ctx: ConnectorContext): Promise<Record<string, string>> {
  const token = ctx.connection.authType === "oauth" ? await ctx.accessToken() : (ctx.connection.secret.token ?? "");
  return {
    authorization: `Bearer ${token}`,
    "notion-version": NOTION_VERSION,
    "content-type": "application/json",
    accept: "application/json",
  };
}

async function post(ctx: ConnectorContext, path: string, body: Record<string, unknown>) {
  return jsonOf(await ctx.http.request(`${NOTION_API}${path}`, { method: "POST", headers: await headers(ctx), body: JSON.stringify(body) }));
}

async function get(ctx: ConnectorContext, path: string) {
  return jsonOf(await ctx.http.request(`${NOTION_API}${path}`, { headers: await headers(ctx) }));
}

function plain(value: unknown): string {
  return listOf(value)
    .map((part) => textOf(part.plain_text))
    .join("");
}

export function notionTitle(page: Record<string, unknown>): string {
  if (textOf(page.object) === "database") return plain(page.title);
  for (const property of Object.values(recordOf(page.properties))) {
    const prop = recordOf(property);
    if (textOf(prop.type) === "title") return plain(prop.title);
  }
  return "";
}

function pageItem(page: Record<string, unknown>, path: string): SyncItem | null {
  const id = textOf(page.id);
  if (!id || textOf(page.object) !== "page" || page.archived === true || page.in_trash === true) return null;
  const title = notionTitle(page) || "Untitled";
  const name = withExtension(sanitizeName(title), "md");
  return {
    externalId: id,
    path: path ? `${path}/${name}` : name,
    name,
    version: textOf(page.last_edited_time),
    size: null,
    contentType: "text/markdown",
    title,
    ref: {},
  };
}

function compactId(id: string): string {
  return urlSegment(id.replace(/-/g, ""));
}

async function childBlocks(ctx: ConnectorContext, id: string, budget: { blocks: number }, depth: number): Promise<NotionBlock[]> {
  const blocks: NotionBlock[] = [];
  let cursor = "";
  do {
    const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
    if (cursor) query.set("start_cursor", cursor);
    const page = await get(ctx, `/blocks/${compactId(id)}/children?${query.toString()}`);
    for (const raw of listOf(page.results)) {
      if (budget.blocks <= 0) return blocks;
      budget.blocks -= 1;
      const type = textOf(raw.type);
      const block: NotionBlock = { type, data: recordOf(raw[type]), children: [] };
      const nestable = raw.has_children === true && type !== "child_page" && type !== "child_database";
      if (nestable && depth < MAX_DEPTH) block.children = await childBlocks(ctx, textOf(raw.id), budget, depth + 1);
      blocks.push(block);
    }
    cursor = page.has_more === true ? textOf(page.next_cursor) : "";
  } while (cursor && budget.blocks > 0);
  return blocks;
}

async function childPages(ctx: ConnectorContext, id: string): Promise<string[]> {
  const ids: string[] = [];
  let cursor = "";
  do {
    const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
    if (cursor) query.set("start_cursor", cursor);
    const page = await get(ctx, `/blocks/${compactId(id)}/children?${query.toString()}`);
    for (const raw of listOf(page.results)) if (textOf(raw.type) === "child_page") ids.push(textOf(raw.id));
    cursor = page.has_more === true ? textOf(page.next_cursor) : "";
  } while (cursor);
  return ids;
}

export const notionConnector: SyncConnector = {
  provider: "notion",
  delta: false,
  minIntervalMs: NOTION_INTERVAL_MS,

  async test(ctx) {
    const me = await get(ctx, "/users/me");
    const bot = recordOf(me.bot);
    return { account: textOf(me.name) || textOf(bot.workspace_name), detail: textOf(bot.workspace_name) };
  },

  async browse(ctx, location) {
    const query = textOf(location.query).slice(0, 100);
    const result = await post(ctx, "/search", { page_size: BROWSE_LIMIT, ...(query ? { query } : {}) });
    return listOf(result.results)
      .filter((entry) => entry.archived !== true && entry.in_trash !== true)
      .map((entry): BrowseEntry => {
        const database = textOf(entry.object) === "database";
        const title = notionTitle(entry) || "Untitled";
        return {
          id: textOf(entry.id),
          name: title,
          kind: database ? "database" : "page",
          hint: textOf(entry.url),
          config: { rootType: database ? "database" : "page", rootId: textOf(entry.id), label: title },
          browsable: false,
        };
      });
  },

  async listPage(ctx, source, state): Promise<SyncPage> {
    const rootType = textOf(source.rootType) || "all";
    const rootId = textOf(source.rootId);
    const saved = recordOf(state);
    if (rootType === "page" && rootId) {
      const queue = state === null ? [rootId] : stringsOf(saved.queue);
      let visited = typeof saved.visited === "number" ? saved.visited : 0;
      const items: SyncItem[] = [];
      const id = queue.shift();
      if (!id) return { items, next: null };
      visited += 1;
      const item = pageItem(await get(ctx, `/pages/${compactId(id)}`), "");
      if (item) items.push(item);
      for (const child of await childPages(ctx, id)) if (visited + queue.length < MAX_PAGES) queue.push(child);
      return { items, next: queue.length ? { queue, visited } : null };
    }
    const cursor = textOf(saved.cursor);
    const body = { page_size: PAGE_SIZE, ...(cursor ? { start_cursor: cursor } : {}) };
    const result =
      rootType === "database" && rootId
        ? await post(ctx, `/databases/${compactId(rootId)}/query`, body)
        : await post(ctx, "/search", { ...body, filter: { property: "object", value: "page" } });
    const items = listOf(result.results)
      .map((page) => pageItem(page, ""))
      .filter((item): item is SyncItem => item !== null);
    const next = result.has_more === true ? textOf(result.next_cursor) : "";
    return { items, next: next ? { cursor: next } : null };
  },

  async fetch(ctx, _source, item) {
    const blocks = await childBlocks(ctx, item.externalId, { blocks: MAX_BLOCKS }, 0);
    const markdown = notionMarkdown(item.title, blocks);
    const payload = utf8(markdown);
    if (payload.byteLength > ctx.fileBytes) throw new SyncError("SYNC_TOO_LARGE");
    return { payload, filename: item.name, contentType: "text/markdown", title: item.title };
  },
};
