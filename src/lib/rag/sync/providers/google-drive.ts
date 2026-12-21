import { contentTypeFor, listOf, numberOf, recordOf, textOf, urlSegment, withExtension } from "@/lib/rag/sync/files";
import { SyncError, jsonOf } from "@/lib/rag/sync/http";
import type { BrowseEntry, ConnectorContext, SyncConnector, SyncItem } from "@/types/knowledge-sync";

export const DRIVE_API = "https://www.googleapis.com/drive/v3";
const FOLDER_TYPE = "application/vnd.google-apps.folder";
const FILE_FIELDS = "nextPageToken,files(id,name,mimeType,md5Checksum,modifiedTime,version,size)";
const PAGE_SIZE = 1000;
const BROWSE_LIMIT = 200;
const MAX_FOLDERS = 5000;
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

export const GOOGLE_EXPORTS: Record<string, { mimeType: string; extension: string }> = {
  "application/vnd.google-apps.document": { mimeType: DOCX, extension: "docx" },
  "application/vnd.google-apps.spreadsheet": { mimeType: XLSX, extension: "xlsx" },
  "application/vnd.google-apps.presentation": { mimeType: PPTX, extension: "pptx" },
};

type Folder = { id: string; path: string };

async function authorized(ctx: ConnectorContext): Promise<Record<string, string>> {
  return { authorization: `Bearer ${await ctx.accessToken()}`, accept: "application/json" };
}

function filesUrl(driveId: string, query: string, pageToken: string, pageSize: number): string {
  const url = new URL(`${DRIVE_API}/files`);
  url.searchParams.set("q", query);
  url.searchParams.set("fields", FILE_FIELDS);
  url.searchParams.set("pageSize", String(pageSize));
  url.searchParams.set("supportsAllDrives", "true");
  url.searchParams.set("includeItemsFromAllDrives", "true");
  if (driveId) {
    url.searchParams.set("corpora", "drive");
    url.searchParams.set("driveId", driveId);
  }
  if (pageToken) url.searchParams.set("pageToken", pageToken);
  return url.toString();
}

function quoted(id: string): string {
  return `'${id.replace(/[\\']/g, "")}'`;
}

export function driveItem(file: Record<string, unknown>, folderPath: string): SyncItem | null {
  const mimeType = textOf(file.mimeType);
  const id = textOf(file.id);
  if (!id || mimeType === FOLDER_TYPE) return null;
  const exported = GOOGLE_EXPORTS[mimeType];
  if (!exported && mimeType.startsWith("application/vnd.google-apps.")) return null;
  const rawName = textOf(file.name) || id;
  const name = exported ? withExtension(rawName, exported.extension) : rawName;
  const version = textOf(file.version) || textOf(file.md5Checksum) || textOf(file.modifiedTime);
  return {
    externalId: id,
    path: folderPath ? `${folderPath}/${name}` : name,
    name,
    version,
    size: exported ? null : numberOf(file.size),
    contentType: exported ? exported.mimeType : contentTypeFor(name, mimeType || "application/octet-stream"),
    title: rawName,
    ref: exported ? { exportType: exported.mimeType } : {},
  };
}

function rootFolder(source: Record<string, unknown>): string {
  const folderId = textOf(source.folderId);
  const driveId = textOf(source.driveId);
  if (folderId && folderId !== "root") return folderId;
  return driveId || "root";
}

export const googleDriveConnector: SyncConnector = {
  provider: "google_drive",
  delta: false,
  minIntervalMs: 0,

  async test(ctx) {
    const about = jsonOf(await ctx.http.request(`${DRIVE_API}/about?fields=user(emailAddress,displayName)`, { headers: await authorized(ctx) }));
    const user = recordOf(about.user);
    return { account: textOf(user.emailAddress) || textOf(user.displayName), detail: "" };
  },

  async browse(ctx, location) {
    const headers = await authorized(ctx);
    const driveId = location.driveId ?? "";
    const folderId = location.folderId ?? "";
    if (!folderId && !driveId) {
      const drives = jsonOf(await ctx.http.request(`${DRIVE_API}/drives?pageSize=100`, { headers }));
      return [
        { id: "root", name: "", kind: "drive", hint: "my_drive", config: { driveId: "", folderId: "root" }, browsable: true },
        ...listOf(drives.drives).map((drive): BrowseEntry => ({
          id: textOf(drive.id),
          name: textOf(drive.name),
          kind: "drive",
          hint: "shared_drive",
          config: { driveId: textOf(drive.id), folderId: textOf(drive.id) },
          browsable: true,
        })),
      ];
    }
    const parent = folderId || driveId;
    const response = jsonOf(
      await ctx.http.request(
        filesUrl(driveId, `${quoted(parent)} in parents and mimeType = '${FOLDER_TYPE}' and trashed = false`, "", BROWSE_LIMIT),
        { headers },
      ),
    );
    return listOf(response.files).map((file): BrowseEntry => ({
      id: textOf(file.id),
      name: textOf(file.name),
      kind: "folder",
      hint: "",
      config: { driveId, folderId: textOf(file.id) },
      browsable: true,
    }));
  },

  async listPage(ctx, source, state) {
    const saved = recordOf(state);
    const driveId = textOf(source.driveId);
    const queue: Folder[] =
      state === null
        ? [{ id: rootFolder(source), path: "" }]
        : listOf(saved.queue).map((entry) => ({ id: textOf(entry.id), path: textOf(entry.path) }));
    let visited = typeof saved.visited === "number" ? saved.visited : 0;
    const current = queue[0];
    if (!current) return { items: [], next: null };
    const pageToken = textOf(saved.pageToken);
    const response = jsonOf(
      await ctx.http.request(filesUrl(driveId, `${quoted(current.id)} in parents and trashed = false`, pageToken, PAGE_SIZE), {
        headers: await authorized(ctx),
      }),
    );
    const items: SyncItem[] = [];
    for (const file of listOf(response.files)) {
      if (textOf(file.mimeType) === FOLDER_TYPE) {
        if (visited + queue.length < MAX_FOLDERS)
          queue.push({ id: textOf(file.id), path: current.path ? `${current.path}/${textOf(file.name)}` : textOf(file.name) });
        continue;
      }
      const item = driveItem(file, current.path);
      if (item) items.push(item);
    }
    const nextToken = textOf(response.nextPageToken);
    if (!nextToken) {
      queue.shift();
      visited += 1;
    }
    return { items, next: queue.length ? { queue, visited, pageToken: nextToken } : null };
  },

  async fetch(ctx, _source, item) {
    const headers = await authorized(ctx);
    const id = urlSegment(item.externalId);
    const url = item.ref.exportType
      ? `${DRIVE_API}/files/${id}/export?mimeType=${encodeURIComponent(item.ref.exportType)}`
      : `${DRIVE_API}/files/${id}?alt=media&supportsAllDrives=true`;
    const response = await ctx.http.request(url, { headers: { ...headers, accept: "*/*" }, maxBytes: ctx.fileBytes });
    if (!response.bytes.byteLength && item.size) throw new SyncError("CONNECTION_RESPONSE_INVALID", response.status);
    return { payload: response.bytes, filename: item.name, contentType: item.contentType, title: item.title };
  },
};
