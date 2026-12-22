import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { uniqueName } from "./database";

export type FakeS3 = { objects: Map<string, Buffer>; deny: { on: boolean }; aborted: string[] };

const escaped = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;");

function failure(status: number, code: string): Response {
  return new Response(`<Error><Code>${code}</Code></Error>`, { status });
}

function listing(objects: Map<string, Buffer>, prefix: string, token: string, pageSize: number): Response {
  const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
  const from = token ? Number(token.split("&")[1]) : 0;
  const page = keys.slice(from, from + pageSize);
  const more = from + pageSize < keys.length;
  const contents = page.map((key) => `<Contents><Key>${escaped(key)}</Key><Size>${objects.get(key)?.length ?? 0}</Size></Contents>`).join("");
  const next = more ? `<NextContinuationToken>${escaped(`t&${from + pageSize}`)}</NextContinuationToken>` : "";
  return new Response(`<ListBucketResult><IsTruncated>${more}</IsTruncated>${contents}${next}</ListBucketResult>`);
}

type Handler = (method: string, url: URL, body: Buffer) => Response | null;

function bucketHandler(bucket: string, pageSize: number): FakeS3 & { handle: Handler } {
  const objects = new Map<string, Buffer>();
  const uploads = new Map<string, Buffer[]>();
  const aborted: string[] = [];
  const deny = { on: false };
  const handle: Handler = (method, url, body) => {
    if (!url.pathname.startsWith(`/${bucket}/`)) return null;
    const key = decodeURIComponent(url.pathname.slice(bucket.length + 2));
    const query = url.searchParams;
    const uploadId = query.get("uploadId") ?? "";
    if (deny.on) return failure(403, "AccessDenied");
    if (method === "GET" && query.has("list-type")) {
      return listing(objects, query.get("prefix") ?? "", query.get("continuation-token") ?? "", pageSize);
    }
    if (method === "POST" && query.has("uploads")) {
      const id = uniqueName("upload");
      uploads.set(id, []);
      return new Response(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (method === "PUT" && uploadId) {
      uploads.get(uploadId)?.push(body);
      return new Response(null, { headers: { etag: `"${query.get("partNumber")}"` } });
    }
    if (method === "POST" && uploadId) {
      objects.set(key, Buffer.concat(uploads.get(uploadId) ?? []));
      return new Response("<CompleteMultipartUploadResult/>");
    }
    if (method === "DELETE") {
      if (uploadId) aborted.push(uploadId);
      else objects.delete(key);
      return new Response(null, { status: 204 });
    }
    if (method === "PUT") {
      objects.set(key, body);
      return new Response(null, { headers: { etag: '"1"' } });
    }
    const stored = objects.get(key);
    return stored ? new Response(new Uint8Array(stored)) : failure(404, "NoSuchKey");
  };
  return { objects, deny, aborted, handle };
}

export function fakeS3(bucket: string, pageSize = 1_000): FakeS3 {
  const storage = bucketHandler(bucket, pageSize);
  const passthrough = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = init?.body ? Buffer.from(init.body as Uint8Array) : Buffer.alloc(0);
    return storage.handle(init?.method ?? "GET", new URL(String(input)), body) ?? passthrough(input, init);
  }) as typeof fetch;
  return storage;
}

export async function serveFakeS3(bucket: string): Promise<FakeS3 & { endpoint: string; stop: () => void }> {
  const storage = bucketHandler(bucket, 1_000);
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    const answer = storage.handle(req.method ?? "GET", new URL(req.url ?? "/", "http://storage.test"), Buffer.concat(parts));
    res.writeHead(answer?.status ?? 404, Object.fromEntries(answer?.headers ?? []));
    res.end(answer ? Buffer.from(await answer.arrayBuffer()) : undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const stop = () => {
    server.close();
    server.closeAllConnections();
  };
  return { ...storage, endpoint: `http://127.0.0.1:${port}`, stop };
}
