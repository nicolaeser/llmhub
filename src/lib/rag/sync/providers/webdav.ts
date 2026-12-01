import { contentTypeFor, numberOf, percentDecode, recordOf, stringsOf, textOf, trimSlashes } from "@/lib/rag/sync/files";
import { SyncError, basicAuth } from "@/lib/rag/sync/http";
import { parseXml, xmlChild, xmlChildren, xmlText, type XmlNode } from "@/lib/rag/sync/xml";
import type { BrowseEntry, ConnectorContext, SyncConnector, SyncItem } from "@/types/knowledge-sync";

const MAX_FOLDERS = 5000;
const MAX_DEPTH = 24;
const FOLDERS_PER_PAGE = 20;
const BROWSE_LIMIT = 500;

const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getetag/><d:getlastmodified/><d:getcontentlength/><d:getcontenttype/><d:displayname/></d:prop></d:propfind>';

type DavEntry = { path: string; folder: boolean; etag: string; modified: string; size: number | null; contentType: string };

function encodePath(path: string): string {
  return trimSlashes(path)
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export function davRoot(config: Record<string, unknown>): string {
  const base = textOf(config.baseUrl).trim().replace(/\/+$/, "");
  if (textOf(config.flavor) !== "nextcloud") return base;
  const user = encodeURIComponent(textOf(config.username));
  return /\/remote\.php\/dav\/files\/[^/]+$/.test(base) ? base : `${base}/remote.php/dav/files/${user}`;
}

function urlFor(ctx: ConnectorContext, path: string, folder: boolean): string {
  const encoded = encodePath(path);
  const root = davRoot(ctx.connection.config);
  return `${root}/${encoded}${folder && encoded ? "/" : ""}`;
}

function headers(ctx: ConnectorContext, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: basicAuth(textOf(ctx.connection.config.username), ctx.connection.secret.password ?? ""), ...extra };
}

function relativeHref(ctx: ConnectorContext, href: string): string | null {
  const rootPath = new URL(davRoot(ctx.connection.config)).pathname.replace(/\/+$/, "");
  const path = percentDecode(URL.canParse(href) ? new URL(href).pathname : href);
  const decodedRoot = percentDecode(rootPath);
  if (path !== decodedRoot && !path.startsWith(`${decodedRoot}/`)) return null;
  const rest = trimSlashes(path.slice(decodedRoot.length));
  if (rest.split("/").some((segment) => segment === ".." || segment === ".")) return null;
  return rest;
}

function entryOf(ctx: ConnectorContext, node: XmlNode): DavEntry | null {
  const path = relativeHref(ctx, xmlText(node, "href"));
  if (path === null) return null;
  const ok = xmlChildren(node, "propstat").find((stat) => /\s200\s/.test(` ${xmlText(stat, "status")} `)) ?? xmlChild(node, "propstat");
  const prop = xmlChild(ok, "prop");
  return {
    path,
    folder: Boolean(xmlChild(prop, "resourcetype", "collection")),
    etag: xmlText(prop, "getetag").replace(/^W\//, "").replace(/"/g, ""),
    modified: xmlText(prop, "getlastmodified"),
    size: numberOf(xmlText(prop, "getcontentlength")),
    contentType: xmlText(prop, "getcontenttype"),
  };
}

async function propfind(ctx: ConnectorContext, path: string, depth: "0" | "1"): Promise<DavEntry[]> {
  const response = await ctx.http.request(urlFor(ctx, path, true), {
    method: "PROPFIND",
    headers: headers(ctx, { depth, "content-type": "application/xml; charset=utf-8" }),
    body: PROPFIND_BODY,
    accept: [207],
  });
  const multistatus = xmlChild(parseXml(response.text()), "multistatus");
  if (!multistatus) throw new SyncError("CONNECTION_RESPONSE_INVALID", response.status);
  return xmlChildren(multistatus, "response")
    .map((node) => entryOf(ctx, node))
    .filter((entry): entry is DavEntry => entry !== null);
}

function children(entries: DavEntry[], folder: string): DavEntry[] {
  const base = trimSlashes(folder);
  return entries.filter((entry) => entry.path !== base);
}

export const webdavConnector: SyncConnector = {
  provider: "webdav",
  delta: false,
  minIntervalMs: 0,

  async test(ctx) {
    const entries = await propfind(ctx, "", "0");
    if (!entries.length) throw new SyncError("CONNECTION_RESPONSE_INVALID");
    return { account: textOf(ctx.connection.config.username), detail: "" };
  },

  async browse(ctx, location) {
    const path = trimSlashes(location.path ?? "");
    const entries = children(await propfind(ctx, path, "1"), path);
    return entries
      .filter((entry) => entry.folder)
      .slice(0, BROWSE_LIMIT)
      .map((entry): BrowseEntry => ({
        id: entry.path,
        name: entry.path.split("/").pop() ?? entry.path,
        kind: "folder",
        hint: `/${entry.path}`,
        config: { path: `/${entry.path}` },
        browsable: true,
      }));
  },

  async listPage(ctx, source, state) {
    const root = trimSlashes(textOf(source.path));
    const saved = recordOf(state);
    const queue = state === null ? [root] : stringsOf(saved.queue);
    let visited = typeof saved.visited === "number" ? saved.visited : 0;
    const items: SyncItem[] = [];
    for (let n = 0; n < FOLDERS_PER_PAGE && queue.length; n++) {
      const folder = queue.shift()!;
      visited += 1;
      for (const entry of children(await propfind(ctx, folder, "1"), folder)) {
        if (entry.folder) {
          const depth = entry.path.split("/").length - (root ? root.split("/").length : 0);
          if (depth <= MAX_DEPTH && visited + queue.length < MAX_FOLDERS) queue.push(entry.path);
          continue;
        }
        const name = entry.path.split("/").pop() ?? entry.path;
        const relative = root && entry.path.startsWith(`${root}/`) ? entry.path.slice(root.length + 1) : entry.path;
        items.push({
          externalId: entry.path,
          path: relative,
          name,
          version: entry.etag || entry.modified,
          size: entry.size,
          contentType: contentTypeFor(name, entry.contentType.split(";")[0] || "application/octet-stream"),
          title: name,
          ref: {},
        });
      }
    }
    return { items, next: queue.length ? { queue, visited } : null };
  },

  async fetch(ctx, _source, item) {
    const response = await ctx.http.request(urlFor(ctx, item.externalId, false), { headers: headers(ctx), maxBytes: ctx.fileBytes });
    return { payload: response.bytes, filename: item.name, contentType: item.contentType, title: item.title };
  },
};
