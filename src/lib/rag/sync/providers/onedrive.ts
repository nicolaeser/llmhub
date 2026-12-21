import { contentTypeFor, listOf, numberOf, percentDecode, recordOf, textOf, trimSlashes, urlSegment } from "@/lib/rag/sync/files";
import { SyncError, jsonOf } from "@/lib/rag/sync/http";
import type { BrowseEntry, ConnectorContext, JsonState, SyncConnector, SyncItem } from "@/types/knowledge-sync";

export const GRAPH_API = "https://graph.microsoft.com/v1.0";
const GRAPH_ORIGIN = new URL(GRAPH_API).origin;
const DELTA_SELECT = "id,name,eTag,cTag,size,file,folder,root,deleted,parentReference";
const BROWSE_LIMIT = 200;

async function authorized(ctx: ConnectorContext): Promise<Record<string, string>> {
  return { authorization: `Bearer ${await ctx.accessToken()}`, accept: "application/json" };
}

function appOnly(ctx: ConnectorContext): boolean {
  return textOf(ctx.connection.config.mode) === "app";
}

function segment(value: string): string {
  return urlSegment(value);
}

export function driveBase(ctx: ConnectorContext, source: Record<string, unknown>): string {
  const driveId = textOf(source.driveId);
  const siteId = textOf(source.siteId);
  if (driveId) return `${GRAPH_API}/drives/${segment(driveId)}`;
  if (siteId) return `${GRAPH_API}/sites/${segment(siteId)}/drive`;
  if (appOnly(ctx)) throw new SyncError("SYNC_NOT_FOUND");
  return `${GRAPH_API}/me/drive`;
}

function graphLink(value: string): string {
  if (!URL.canParse(value) || new URL(value).origin !== GRAPH_ORIGIN) throw new SyncError("CONNECTION_RESPONSE_INVALID");
  return value;
}

export function graphPath(item: Record<string, unknown>): string {
  const parent = textOf(recordOf(item.parentReference).path);
  const colon = parent.indexOf(":");
  const folder = colon >= 0 ? trimSlashes(percentDecode(parent.slice(colon + 1))) : "";
  const name = textOf(item.name);
  return folder ? `${folder}/${name}` : name;
}

async function scopePath(ctx: ConnectorContext, source: Record<string, unknown>): Promise<string> {
  const folderId = textOf(source.folderId);
  if (!folderId) return "";
  const item = jsonOf(
    await ctx.http.request(`${driveBase(ctx, source)}/items/${segment(folderId)}?$select=id,name,parentReference,root`, {
      headers: await authorized(ctx),
    }),
  );
  return item.root ? "" : graphPath(item);
}

function within(scope: string, path: string): boolean {
  return !scope || path.startsWith(`${scope}/`);
}

export const onedriveConnector: SyncConnector = {
  provider: "onedrive",
  delta: true,
  minIntervalMs: 0,

  async test(ctx) {
    const headers = await authorized(ctx);
    if (appOnly(ctx)) {
      const site = jsonOf(await ctx.http.request(`${GRAPH_API}/sites/root?$select=webUrl,displayName`, { headers }));
      return { account: textOf(site.webUrl) || textOf(site.displayName), detail: "app" };
    }
    const me = jsonOf(await ctx.http.request(`${GRAPH_API}/me?$select=userPrincipalName,mail,displayName`, { headers }));
    return { account: textOf(me.mail) || textOf(me.userPrincipalName) || textOf(me.displayName), detail: "delegated" };
  },

  async browse(ctx, location) {
    const headers = await authorized(ctx);
    const siteId = location.siteId ?? "";
    const driveId = location.driveId ?? "";
    const folderId = location.folderId ?? "";
    if (!siteId && !driveId) {
      const sites = jsonOf(await ctx.http.request(`${GRAPH_API}/sites?search=*&$top=50&$select=id,displayName,webUrl`, { headers }));
      const siteEntries = listOf(sites.value).map((site): BrowseEntry => ({
        id: textOf(site.id),
        name: textOf(site.displayName),
        kind: "site",
        hint: textOf(site.webUrl),
        config: { siteId: textOf(site.id), driveId: "", folderId: "" },
        browsable: true,
      }));
      return appOnly(ctx)
        ? siteEntries
        : [
            { id: "me", name: "", kind: "drive", hint: "my_drive", config: { siteId: "", driveId: "", folderId: "" }, browsable: true },
            ...siteEntries,
          ];
    }
    if (siteId && !driveId) {
      const drives = jsonOf(await ctx.http.request(`${GRAPH_API}/sites/${segment(siteId)}/drives?$select=id,name,webUrl`, { headers }));
      return listOf(drives.value).map((drive): BrowseEntry => ({
        id: textOf(drive.id),
        name: textOf(drive.name),
        kind: "drive",
        hint: textOf(drive.webUrl),
        config: { siteId, driveId: textOf(drive.id), folderId: "" },
        browsable: true,
      }));
    }
    const base = driveBase(ctx, { siteId, driveId });
    const parent = folderId ? `${base}/items/${segment(folderId)}` : `${base}/root`;
    const children = jsonOf(
      await ctx.http.request(`${parent}/children?$top=${BROWSE_LIMIT}&$select=id,name,folder,parentReference`, { headers }),
    );
    return listOf(children.value)
      .filter((item) => item.folder)
      .map((item): BrowseEntry => ({
        id: textOf(item.id),
        name: textOf(item.name),
        kind: "folder",
        hint: graphPath(item),
        config: { siteId, driveId: textOf(recordOf(item.parentReference).driveId) || driveId, folderId: textOf(item.id) },
        browsable: true,
      }));
  },

  async listPage(ctx, source, state: JsonState, delta) {
    const saved = recordOf(state);
    const scope = state === null ? await scopePath(ctx, source) : textOf(saved.scope);
    const url =
      state !== null && textOf(saved.next)
        ? graphLink(textOf(saved.next))
        : delta
          ? graphLink(delta)
          : `${driveBase(ctx, source)}/root/delta?$select=${DELTA_SELECT}`;
    const page = jsonOf(await ctx.http.request(url, { headers: await authorized(ctx), maxBytes: 32 * 1024 * 1024 }));
    const items: SyncItem[] = [];
    const removed: string[] = [];
    for (const entry of listOf(page.value)) {
      const id = textOf(entry.id);
      if (!id) continue;
      if (entry.deleted) {
        removed.push(id);
        continue;
      }
      if (!entry.file) continue;
      const path = graphPath(entry);
      if (!within(scope, path)) {
        removed.push(id);
        continue;
      }
      const name = textOf(entry.name);
      items.push({
        externalId: id,
        path: scope ? path.slice(scope.length + 1) : path,
        name,
        version: textOf(entry.cTag) || textOf(entry.eTag),
        size: numberOf(entry.size),
        contentType: contentTypeFor(name, textOf(recordOf(entry.file).mimeType) || "application/octet-stream"),
        title: name,
        ref: { driveId: textOf(recordOf(entry.parentReference).driveId) },
      });
    }
    const next = textOf(page["@odata.nextLink"]);
    const deltaLink = textOf(page["@odata.deltaLink"]);
    if (next) return { items, removed, next: { next: graphLink(next), scope } };
    return { items, removed, next: null, delta: deltaLink ? graphLink(deltaLink) : undefined };
  },

  async fetch(ctx, source, item) {
    const base = item.ref.driveId ? `${GRAPH_API}/drives/${segment(item.ref.driveId)}` : driveBase(ctx, source);
    const response = await ctx.http.request(`${base}/items/${segment(item.externalId)}/content`, {
      headers: { ...(await authorized(ctx)), accept: "*/*" },
      maxBytes: ctx.fileBytes,
    });
    return { payload: response.bytes, filename: item.name, contentType: item.contentType, title: item.title };
  },
};
