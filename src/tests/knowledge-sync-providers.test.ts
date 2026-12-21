import assert from "node:assert/strict";
import { test } from "bun:test";
import { SyncError, createSyncHttp } from "@/lib/rag/sync/http";
import { blocksMarkdown, confluenceHtml } from "@/lib/rag/sync/markup";
import { confluenceConnector } from "@/lib/rag/sync/providers/confluence";
import { gitConnector } from "@/lib/rag/sync/providers/git";
import { googleDriveConnector } from "@/lib/rag/sync/providers/google-drive";
import { NOTION_INTERVAL_MS, notionConnector } from "@/lib/rag/sync/providers/notion";
import { onedriveConnector } from "@/lib/rag/sync/providers/onedrive";
import { s3Connector } from "@/lib/rag/sync/providers/s3";
import { webdavConnector } from "@/lib/rag/sync/providers/webdav";
import { wikijsConnector } from "@/lib/rag/sync/providers/wikijs";
import type { ConnectionProvider } from "@/types/knowledge";
import type { ConnectorContext, SyncItem, SyncPage } from "@/types/knowledge-sync";

type Call = { url: string; method: string; headers: Record<string, string>; body?: string };
type Route = (call: Call) => Response | null;

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
}

function xml(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "application/xml" } });
}

function contextOf(
  provider: ConnectionProvider,
  config: Record<string, unknown>,
  secret: Record<string, string>,
  routes: Route[],
  options: { internal?: boolean; authType?: "static" | "oauth" } = {},
): { ctx: ConnectorContext; calls: Call[] } {
  const calls: Call[] = [];
  const http = createSyncHttp({
    transport: async (url, init) => {
      const call = { url, method: init.method, headers: init.headers, body: init.body };
      calls.push(call);
      for (const route of routes) {
        const response = route(call);
        if (response) return response;
      }
      return new Response("not found", { status: 404 });
    },
    internal: options.internal ?? false,
    signal: new AbortController().signal,
    wait: async () => undefined,
  });
  return {
    calls,
    ctx: {
      connection: {
        id: "conn",
        orgId: "org",
        provider,
        authType: options.authType ?? "static",
        config,
        secret,
        internal: options.internal ?? false,
      },
      http,
      signal: new AbortController().signal,
      fileBytes: 1024 * 1024,
      accessToken: async () => "oauth-token",
    },
  };
}

function driveQuery(call: Call): string {
  return call.url.includes("/drive/v3/files?") ? (new URL(call.url).searchParams.get("q") ?? "") : "";
}

function codeOf(err: unknown): string {
  return err instanceof SyncError ? err.code : String(err);
}

async function listAll(
  connector: {
    listPage: (ctx: ConnectorContext, source: Record<string, unknown>, state: SyncPage["next"], delta: string | null) => Promise<SyncPage>;
  },
  ctx: ConnectorContext,
  source: Record<string, unknown>,
  delta: string | null = null,
) {
  const items: SyncItem[] = [];
  const removed: string[] = [];
  let state: SyncPage["next"] = null;
  let pages = 0;
  let last: SyncPage;
  do {
    last = await connector.listPage(ctx, source, state, delta);
    items.push(...last.items);
    removed.push(...(last.removed ?? []));
    state = last.next;
    pages += 1;
  } while (state !== null && pages < 20);
  return { items, removed, pages, delta: last.delta };
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

test("S3 lists objects page by page with ETag versions and signs path-style requests for custom endpoints", async () => {
  const page = (keys: string[], next: string) =>
    xml(
      `<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>${next ? "true" : "false"}</IsTruncated>${keys
        .map(
          (key) =>
            `<Contents><Key>${key}</Key><ETag>&quot;etag-${key}&quot;</ETag><Size>12</Size><LastModified>2026-11-01T00:00:00.000Z</LastModified></Contents>`,
        )
        .join("")}${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ""}</ListBucketResult>`,
    );
  const { ctx, calls } = contextOf(
    "s3",
    { preset: "minio", endpoint: "https://minio.example.com", region: "us-east-1", addressing: "auto", accessKeyId: "AKIDEXAMPLE" },
    { secretAccessKey: "secret" },
    [
      (call) => (call.url.includes("continuation-token=tok2") ? page(["docs/c.pdf"], "") : null),
      (call) => (call.url.includes("list-type=2") ? page(["docs/", "docs/a.md", "docs/sub/b.md"], "tok2") : null),
      (call) => (call.url.endsWith("/handbook/docs/a.md") ? new Response("# A") : null),
    ],
  );
  const listing = await listAll(s3Connector, ctx, { bucket: "handbook", prefix: "docs/" });
  assert.equal(listing.pages, 2);
  assert.deepEqual(
    listing.items.map((entry) => [entry.externalId, entry.path, entry.version]),
    [
      ["docs/a.md", "a.md", "etag-docs/a.md"],
      ["docs/sub/b.md", "sub/b.md", "etag-docs/sub/b.md"],
      ["docs/c.pdf", "c.pdf", "etag-docs/c.pdf"],
    ],
  );
  assert.ok(calls[0]!.url.startsWith("https://minio.example.com/handbook?"));
  assert.match(calls[0]!.headers.authorization!, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//);
  const fetched = await s3Connector.fetch(ctx, { bucket: "handbook" }, listing.items[0]!);
  assert.equal(text(fetched.payload), "# A");
});

test("S3 tests treat a hidden bucket list as valid keys, reject bad keys, and refuse private endpoints", async () => {
  const denied = contextOf("s3", { endpoint: "https://s3.example.com", accessKeyId: "AK" }, { secretAccessKey: "s" }, [
    () => xml("<Error><Code>AccessDenied</Code></Error>", 403),
  ]);
  assert.deepEqual(await s3Connector.test(denied.ctx), { account: "AK", detail: "buckets_hidden" });
  const invalid = contextOf("s3", { endpoint: "https://s3.example.com", accessKeyId: "AK" }, { secretAccessKey: "s" }, [
    () => xml("<Error><Code>InvalidAccessKeyId</Code></Error>", 403),
  ]);
  await assert.rejects(s3Connector.test(invalid.ctx), (err) => codeOf(err) === "CONNECTION_REJECTED");
  const internal = contextOf("s3", { endpoint: "http://10.1.2.3:9000", accessKeyId: "AK" }, { secretAccessKey: "s" }, [() => new Response("")]);
  await assert.rejects(s3Connector.listPage(internal.ctx, { bucket: "docs" }, null, null), (err) => codeOf(err) === "CONNECTION_URL_BLOCKED");
  assert.equal(internal.calls.length, 0);
});

test("WebDAV walks Nextcloud folders with PROPFIND depth 1 and uses ETags as versions", async () => {
  const multistatus = (entries: string) => xml(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${entries}</d:multistatus>`, 207);
  const entry = (href: string, folder: boolean, etag = "") =>
    `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${folder ? "<d:resourcetype><d:collection/></d:resourcetype>" : "<d:resourcetype/>"}<d:getetag>&quot;${etag}&quot;</d:getetag><d:getcontentlength>5</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
  const root = "/remote.php/dav/files/anna";
  const { ctx, calls } = contextOf(
    "webdav",
    { flavor: "nextcloud", baseUrl: "https://cloud.example.com", username: "anna" },
    { password: "app-pass" },
    [
      (call) =>
        call.method === "PROPFIND" && call.url === `https://cloud.example.com${root}/Handbook/`
          ? multistatus(
              entry(`${root}/Handbook/`, true) + entry(`${root}/Handbook/Intro%20Text.md`, false, "e1") + entry(`${root}/Handbook/Sub/`, true),
            )
          : null,
      (call) =>
        call.method === "PROPFIND" && call.url.endsWith("/Handbook/Sub/")
          ? multistatus(entry(`${root}/Handbook/Sub/`, true) + entry(`${root}/Handbook/Sub/b.pdf`, false, "e2"))
          : null,
      (call) => (call.method === "GET" && call.url.endsWith("/Handbook/Intro%20Text.md") ? new Response("hello") : null),
    ],
  );
  const listing = await listAll(webdavConnector, ctx, { path: "/Handbook" });
  assert.deepEqual(
    listing.items.map((entry) => [entry.externalId, entry.path, entry.version]),
    [
      ["Handbook/Intro Text.md", "Intro Text.md", "e1"],
      ["Handbook/Sub/b.pdf", "Sub/b.pdf", "e2"],
    ],
  );
  assert.equal(calls[0]!.headers.depth, "1");
  assert.equal(calls[0]!.headers.authorization, `Basic ${Buffer.from("anna:app-pass").toString("base64")}`);
  assert.equal(text((await webdavConnector.fetch(ctx, {}, listing.items[0]!)).payload), "hello");
  const rejected = contextOf("webdav", { flavor: "webdav", baseUrl: "https://dav.example.com", username: "x" }, { password: "bad" }, [
    () => new Response("", { status: 401 }),
  ]);
  await assert.rejects(webdavConnector.test(rejected.ctx), (err) => codeOf(err) === "CONNECTION_REJECTED");
});

test("GitHub lists a recursive tree under a path prefix with blob SHAs and fetches raw blobs", async () => {
  const { ctx, calls } = contextOf("git", { flavor: "github", baseUrl: "" }, { token: "ghp_x" }, [
    (call) => (call.url.includes("/repos/acme/docs/commits?") ? json([{ sha: "c1", commit: { tree: { sha: "t1" } } }]) : null),
    (call) =>
      call.url.endsWith("/repos/acme/docs/git/trees/t1?recursive=1")
        ? json({
            truncated: false,
            tree: [
              { path: "wiki", type: "tree", sha: "t2" },
              { path: "wiki/Home.md", type: "blob", sha: "b1", size: 10 },
              { path: "src/index.ts", type: "blob", sha: "b2", size: 10 },
            ],
          })
        : null,
    (call) => (call.url.endsWith("/git/blobs/b1") ? new Response("# Home") : null),
  ]);
  const listing = await listAll(gitConnector, ctx, { repo: "acme/docs", ref: "main", path: "wiki" });
  assert.deepEqual(
    listing.items.map((entry) => [entry.externalId, entry.path, entry.version]),
    [["wiki/Home.md", "Home.md", "b1"]],
  );
  assert.ok(calls[0]!.url.includes("sha=main"));
  assert.equal(calls[0]!.headers.authorization, "Bearer ghp_x");
  const fetched = await gitConnector.fetch(ctx, { repo: "acme/docs" }, listing.items[0]!);
  assert.equal(text(fetched.payload), "# Home");
  assert.equal(calls.at(-1)!.headers.accept, "application/vnd.github.raw+json");
});

test("GitHub falls back to walking trees when the recursive tree is truncated", async () => {
  const { ctx } = contextOf("git", { flavor: "github" }, { token: "t" }, [
    (call) => (call.url.endsWith("/repos/acme/big") ? json({ default_branch: "trunk" }) : null),
    (call) =>
      call.url.includes("/commits?") && call.url.includes("sha=trunk") ? json([{ sha: "c1", commit: { tree: { sha: "root" } } }]) : null,
    (call) => (call.url.endsWith("/git/trees/root?recursive=1") ? json({ truncated: true, tree: [] }) : null),
    (call) =>
      call.url.endsWith("/git/trees/root")
        ? json({
            tree: [
              { path: "docs", type: "tree", sha: "d" },
              { path: "README.md", type: "blob", sha: "r" },
            ],
          })
        : null,
    (call) => (call.url.endsWith("/git/trees/d") ? json({ tree: [{ path: "a.md", type: "blob", sha: "a" }] }) : null),
  ]);
  const listing = await listAll(gitConnector, ctx, { repo: "acme/big", ref: "" });
  assert.deepEqual(listing.items.map((entry) => entry.externalId).sort(), ["README.md", "docs/a.md"]);
});

test("GitLab pages through the repository tree and fetches raw blobs from a self-hosted server", async () => {
  const { ctx, calls } = contextOf("git", { flavor: "gitlab", baseUrl: "https://git.example.com" }, { token: "glpat" }, [
    (call) =>
      call.url.includes("/repository/tree") && call.url.includes("page=1&")
        ? json(
            [
              { id: "s1", name: "a.md", type: "blob", path: "docs/a.md" },
              { id: "t", name: "sub", type: "tree", path: "docs/sub" },
            ],
            { headers: { "x-next-page": "2" } },
          )
        : null,
    (call) =>
      call.url.includes("/repository/tree") && call.url.includes("page=2&")
        ? json([{ id: "s2", name: "b.md", type: "blob", path: "docs/sub/b.md" }])
        : null,
    (call) => (call.url.endsWith("/repository/blobs/s1/raw") ? new Response("A") : null),
  ]);
  const listing = await listAll(gitConnector, ctx, { repo: "group/handbook", ref: "main", path: "docs" });
  assert.deepEqual(
    listing.items.map((entry) => [entry.path, entry.version]),
    [
      ["a.md", "s1"],
      ["sub/b.md", "s2"],
    ],
  );
  assert.ok(calls[0]!.url.startsWith("https://git.example.com/api/v4/projects/group%2Fhandbook/repository/tree?"));
  assert.equal(text((await gitConnector.fetch(ctx, { repo: "group/handbook" }, listing.items[0]!)).payload), "A");
});

test("Google Drive walks folders, exports Google Docs to Office formats, and downloads binaries", async () => {
  const { ctx, calls } = contextOf("google_drive", { clientId: "cid" }, { clientSecret: "s" }, [
    (call) =>
      driveQuery(call) === "'root-folder' in parents and trashed = false" && !call.url.includes("pageToken")
        ? json({
            nextPageToken: "p2",
            files: [
              {
                id: "doc1",
                name: "Handbook",
                mimeType: "application/vnd.google-apps.document",
                version: "7",
                modifiedTime: "2026-11-01T00:00:00Z",
              },
              { id: "fold", name: "Policies", mimeType: "application/vnd.google-apps.folder" },
            ],
          })
        : null,
    (call) =>
      call.url.includes("pageToken=p2")
        ? json({
            files: [
              { id: "pdf1", name: "Rules.pdf", mimeType: "application/pdf", md5Checksum: "m1", size: "100", version: "3" },
              { id: "form", name: "Survey", mimeType: "application/vnd.google-apps.form", version: "1" },
            ],
          })
        : null,
    (call) =>
      driveQuery(call) === "'fold' in parents and trashed = false"
        ? json({ files: [{ id: "sheet", name: "Budget", mimeType: "application/vnd.google-apps.spreadsheet", version: "2" }] })
        : null,
    (call) => (call.url.includes("/files/doc1/export?") ? new Response("PK-docx") : null),
    (call) => (call.url.includes("/files/pdf1?alt=media") ? new Response("%PDF") : null),
  ]);
  const listing = await listAll(googleDriveConnector, ctx, { folderId: "root-folder", driveId: "" });
  assert.deepEqual(
    listing.items.map((entry) => [entry.externalId, entry.path, entry.contentType.split(".").pop(), entry.version]),
    [
      ["doc1", "Handbook.docx", "document", "7"],
      ["pdf1", "Rules.pdf", "application/pdf", "3"],
      ["sheet", "Policies/Budget.xlsx", "sheet", "2"],
    ],
  );
  assert.equal(calls[0]!.headers.authorization, "Bearer oauth-token");
  const exported = await googleDriveConnector.fetch(ctx, {}, listing.items[0]!);
  assert.equal(text(exported.payload), "PK-docx");
  assert.ok(
    calls.at(-1)!.url.includes(`mimeType=${encodeURIComponent("application/vnd.openxmlformats-officedocument.wordprocessingml.document")}`),
  );
  assert.equal(text((await googleDriveConnector.fetch(ctx, {}, listing.items[1]!)).payload), "%PDF");
});

test("OneDrive follows delta pages, reports deletions and moves out of scope, and refuses foreign next links", async () => {
  const base = "https://graph.microsoft.com/v1.0";
  const { ctx, calls } = contextOf("onedrive", { mode: "delegated", tenantId: "contoso", clientId: "c" }, { clientSecret: "s" }, [
    (call) =>
      call.url.startsWith(`${base}/drives/d1/items/f1?`) ? json({ id: "f1", name: "Docs", parentReference: { path: "/drive/root:" } }) : null,
    (call) =>
      call.url.endsWith("token=page2")
        ? json({ value: [{ id: "i9", deleted: {} }], "@odata.deltaLink": `${base}/drives/d1/root/delta?token=next` })
        : null,
    (call) =>
      call.url.startsWith(`${base}/drives/d1/root/delta?`)
        ? json({
            value: [
              { id: "f1", name: "Docs", folder: {}, parentReference: { path: "/drive/root:" } },
              {
                id: "i1",
                name: "Guide.docx",
                file: { mimeType: "application/msword" },
                cTag: "c1",
                eTag: "e1",
                size: 4,
                parentReference: { driveId: "d1", path: "/drive/root:/Docs/Team%20A" },
              },
              { id: "i2", name: "Other.md", file: {}, cTag: "c2", parentReference: { driveId: "d1", path: "/drive/root:/Private" } },
            ],
            "@odata.nextLink": `${base}/drives/d1/root/delta?token=page2`,
          })
        : null,
    (call) =>
      call.url.endsWith("/items/i1/content")
        ? new Response(null, { status: 302, headers: { location: "https://contoso.sharepoint.com/download/i1" } })
        : null,
    (call) => (call.url === "https://contoso.sharepoint.com/download/i1" ? new Response("DOCX") : null),
  ]);
  const listing = await listAll(onedriveConnector, ctx, { driveId: "d1", folderId: "f1" });
  assert.deepEqual(
    listing.items.map((entry) => [entry.externalId, entry.path, entry.version]),
    [["i1", "Team A/Guide.docx", "c1"]],
  );
  assert.deepEqual(listing.removed, ["i2", "i9"]);
  assert.equal(listing.delta, `${base}/drives/d1/root/delta?token=next`);
  const fetched = await onedriveConnector.fetch(ctx, {}, listing.items[0]!);
  assert.equal(text(fetched.payload), "DOCX");
  assert.equal(calls.at(-1)!.headers.authorization, undefined);
  await assert.rejects(
    onedriveConnector.listPage(ctx, { driveId: "d1" }, { next: "https://evil.example.com/steal", scope: "" }, null),
    (err) => codeOf(err) === "CONNECTION_RESPONSE_INVALID",
  );
});

test("Confluence pages through a space and turns export or storage bodies into clean HTML", async () => {
  const { ctx, calls } = contextOf(
    "confluence",
    { flavor: "cloud", baseUrl: "https://acme.atlassian.net", email: "ops@acme.test" },
    { token: "api" },
    [
      (call) =>
        call.url.includes("cursor=abc")
          ? json({ results: [{ id: "12", title: "On call", version: { number: 1 } }], _links: { base: "https://acme.atlassian.net/wiki" } })
          : null,
      (call) =>
        call.url.includes("/wiki/rest/api/content?") && call.url.includes("spaceKey=ENG")
          ? json({
              results: [{ id: "11", title: "Runbook", version: { number: 4 } }],
              _links: { base: "https://acme.atlassian.net/wiki", next: "/rest/api/content?spaceKey=ENG&cursor=abc" },
            })
          : null,
      (call) =>
        call.url.includes("/content/11?")
          ? json({
              title: "Runbook",
              body: {
                storage: {
                  value:
                    '<p>Restart <ac:link><ri:page ri:content-title="Service A"/></ac:link></p><ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[systemctl restart a <now>]]></ac:plain-text-body></ac:structured-macro><script>alert(1)</script>',
                },
              },
            })
          : null,
    ],
  );
  const listing = await listAll(confluenceConnector, ctx, { spaceKey: "ENG" });
  assert.deepEqual(
    listing.items.map((entry) => [entry.externalId, entry.name, entry.version]),
    [
      ["11", "Runbook.html", "4"],
      ["12", "On call.html", "1"],
    ],
  );
  assert.equal(calls[0]!.headers.authorization, `Basic ${Buffer.from("ops@acme.test:api").toString("base64")}`);
  const html = text((await confluenceConnector.fetch(ctx, {}, listing.items[0]!)).payload);
  assert.match(html, /<title>Runbook<\/title>/);
  assert.match(html, /Restart\s+Service A/);
  assert.match(html, /<pre>systemctl restart a &lt;now&gt;<\/pre>/);
  assert.doesNotMatch(html, /script|ac:|ri:/);
  const datacenter = contextOf("confluence", { flavor: "datacenter", baseUrl: "https://wiki.acme.test" }, { token: "pat" }, [
    (call) => (call.url === "https://wiki.acme.test/rest/api/user/current" ? json({ username: "ops", displayName: "Ops" }) : null),
  ]);
  assert.equal((await confluenceConnector.test(datacenter.ctx)).account, "Ops");
  assert.equal(datacenter.calls[0]!.headers.authorization, "Bearer pat");
  const foreign = contextOf("confluence", { flavor: "cloud", baseUrl: "https://acme.atlassian.net" }, { token: "x" }, [
    () => json({ results: [], _links: { base: "https://evil.example.com", next: "/steal" } }),
  ]);
  await assert.rejects(
    confluenceConnector.listPage(foreign.ctx, { spaceKey: "ENG" }, null, null),
    (err) => codeOf(err) === "CONNECTION_RESPONSE_INVALID",
  );
});

test("Notion lists shared pages with their edit time and renders nested blocks as Markdown", async () => {
  const rich = (content: string, annotations: Record<string, boolean> = {}) => [{ plain_text: content, annotations, href: null }];
  const { ctx, calls } = contextOf("notion", {}, { token: "secret_x" }, [
    (call) =>
      call.url.endsWith("/v1/search") && !call.body?.includes("start_cursor")
        ? json({
            results: [
              {
                object: "page",
                id: "p-1",
                last_edited_time: "2026-11-02T10:00:00.000Z",
                properties: { Name: { type: "title", title: rich("Onboarding") } },
              },
            ],
            has_more: true,
            next_cursor: "n2",
          })
        : null,
    (call) =>
      call.url.endsWith("/v1/search")
        ? json({ results: [{ object: "page", id: "p-2", archived: true, properties: {} }], has_more: false })
        : null,
    (call) =>
      call.url.includes("/blocks/p1/children")
        ? json({
            results: [
              { id: "b1", type: "heading_1", heading_1: { rich_text: rich("Welcome") } },
              {
                id: "b2",
                type: "paragraph",
                paragraph: {
                  rich_text: [...rich("Read the "), { plain_text: "guide", annotations: { bold: true }, href: "https://example.com/g" }],
                },
              },
              { id: "b3", type: "bulleted_list_item", has_children: true, bulleted_list_item: { rich_text: rich("Accounts") } },
              { id: "b4", type: "to_do", to_do: { rich_text: rich("Laptop"), checked: true } },
              { id: "b5", type: "code", code: { language: "bash", rich_text: rich("make setup") } },
              { id: "b6", type: "callout", callout: { icon: { emoji: "💡" }, rich_text: rich("Ask anytime") } },
              { id: "b7", type: "table", has_children: true, table: {} },
            ],
            has_more: false,
          })
        : null,
    (call) =>
      call.url.includes("/blocks/b3/children")
        ? json({ results: [{ id: "c1", type: "numbered_list_item", numbered_list_item: { rich_text: rich("Email") } }], has_more: false })
        : null,
    (call) =>
      call.url.includes("/blocks/b7/children")
        ? json({
            results: [
              { id: "r1", type: "table_row", table_row: { cells: [rich("Tool"), rich("Owner")] } },
              { id: "r2", type: "table_row", table_row: { cells: [rich("VPN"), rich("IT | Ops")] } },
            ],
            has_more: false,
          })
        : null,
  ]);
  const listing = await listAll(notionConnector, ctx, { rootType: "all" });
  assert.deepEqual(
    listing.items.map((entry) => [entry.externalId, entry.name, entry.version]),
    [["p-1", "Onboarding.md", "2026-11-02T10:00:00.000Z"]],
  );
  assert.equal(calls[0]!.headers["notion-version"], "2022-06-28");
  assert.ok(notionConnector.minIntervalMs >= 334 && NOTION_INTERVAL_MS >= 334);
  const markdown = text((await notionConnector.fetch(ctx, {}, listing.items[0]!)).payload);
  assert.equal(
    markdown,
    [
      "# Onboarding",
      "",
      "# Welcome",
      "",
      "Read the [**guide**](https://example.com/g)",
      "",
      "- Accounts\n  1. Email",
      "",
      "- [x] Laptop",
      "",
      "```bash\nmake setup\n```",
      "",
      "> 💡 Ask anytime",
      "",
      "| Tool | Owner |\n| --- | --- |\n| VPN | IT \\| Ops |",
      "",
    ].join("\n"),
  );
  assert.equal(blocksMarkdown([{ type: "quote", data: { rich_text: rich("a\nb") }, children: [] }]), "> a\n> b");
});

test("Wiki.js lists pages below a path with update times and maps GraphQL permission errors", async () => {
  const { ctx, calls } = contextOf("wikijs", { baseUrl: "https://wiki.example.com" }, { apiKey: "key" }, [
    (call) =>
      call.body?.includes("list(")
        ? json({
            data: {
              pages: {
                list: [
                  { id: 1, path: "handbook/intro", locale: "en", title: "Intro", updatedAt: "2026-11-01T00:00:00Z", isPublished: true },
                  { id: 2, path: "blog/post", locale: "en", title: "Post", updatedAt: "2026-11-01T00:00:00Z", isPublished: true },
                ],
              },
            },
          })
        : null,
    (call) =>
      call.body?.includes("single(")
        ? json({
            data: {
              pages: {
                single: { id: 1, path: "handbook/intro", title: "Intro", description: "Start here", contentType: "markdown", content: "Hello" },
              },
            },
          })
        : null,
  ]);
  const listing = await listAll(wikijsConnector, ctx, { pathPrefix: "handbook", locale: "" });
  assert.deepEqual(
    listing.items.map((entry) => [entry.externalId, entry.path, entry.version]),
    [["1", "en/handbook/intro", "2026-11-01T00:00:00Z"]],
  );
  assert.equal(calls[0]!.url, "https://wiki.example.com/graphql");
  assert.equal(calls[0]!.headers.authorization, "Bearer key");
  assert.equal(text((await wikijsConnector.fetch(ctx, {}, listing.items[0]!)).payload), "# Intro\n\nStart here\n\nHello\n");
  const forbidden = contextOf("wikijs", { baseUrl: "https://wiki.example.com" }, { apiKey: "bad" }, [
    () => json({ errors: [{ message: "Forbidden" }] }),
  ]);
  await assert.rejects(wikijsConnector.test(forbidden.ctx), (err) => codeOf(err) === "CONNECTION_REJECTED");
  const internal = contextOf("wikijs", { baseUrl: "http://192.168.0.10" }, { apiKey: "k" }, [() => json({ data: { pages: { list: [] } } })]);
  await assert.rejects(wikijsConnector.test(internal.ctx), (err) => codeOf(err) === "CONNECTION_URL_BLOCKED");
  const allowed = contextOf("wikijs", { baseUrl: "http://192.168.0.10" }, { apiKey: "k" }, [() => json({ data: { pages: { list: [] } } })], {
    internal: true,
  });
  assert.equal((await wikijsConnector.test(allowed.ctx)).account, "192.168.0.10");
});

test("Confluence storage markup keeps text and drops macros and script content", () => {
  const html = confluenceHtml('<p>A<ac:emoticon ac:name="smile"/></p><ri:user ri:account-id="1"/><style>p{}</style><p onclick="x()">B</p>');
  assert.doesNotMatch(html, /ac:|ri:|style|onclick/);
  assert.match(html, /<p>A\s*<\/p>/);
  assert.match(html, /<p>B<\/p>/);
});

test("Confluence markup removes active content that one replacement would reassemble", () => {
  const html = confluenceHtml('<p onclick=alert(1) class="ok">A</p><script<script>hidden</script>>alert(2)</script><img src="x" onerror="y">');
  assert.equal(html.includes("onclick"), false);
  assert.equal(html.includes("onerror"), false);
  assert.equal(html.includes("<script"), false);
  assert.equal(html.includes("alert(2)"), false);
  assert.equal(html.includes("hidden"), false);
  assert.match(html, /<p class="ok">A<\/p>/);
  assert.match(html, /<img src="x">/);
  const split = confluenceHtml("<scr<script>hidden</script>ipt>alert(2)</script>");
  assert.equal(split.includes("<script"), false);
  assert.equal(split.includes("hidden"), false);
  assert.equal(confluenceHtml("a < b and <p onclick=alert(1)<b>c</b>"), "a &lt; b and &lt;p onclick=alert(1)<b>c</b>");
});

test("Notion table cells escape backslashes before pipes", () => {
  const cell = (content: string) => [{ plain_text: content, annotations: {}, href: null }];
  const row = (content: string) => ({ type: "table_row", data: { cells: [cell(content)] }, children: [] });
  assert.equal(
    blocksMarkdown([{ type: "table", data: {}, children: [row("a\\|b"), row("IT | Ops")] }]),
    "| a\\\\\\|b |\n| --- |\n| IT \\| Ops |",
  );
});

test("client-supplied locations cannot climb out of their API path with dot segments", async () => {
  const git = contextOf("git", { flavor: "github" }, { token: "t" }, [() => json([])]);
  await assert.rejects(gitConnector.browse(git.ctx, { repo: "../user" }), (err) => codeOf(err) === "SYNC_NOT_FOUND");
  await assert.rejects(gitConnector.browse(git.ctx, { repo: "acme/.." }), (err) => codeOf(err) === "SYNC_NOT_FOUND");
  await gitConnector.browse(git.ctx, { repo: "acme/docs", path: "../../user" });
  assert.equal(git.calls.length, 1);
  assert.equal(new URL(git.calls[0]!.url).pathname, "/repos/acme/docs/contents/user");
  const graph = contextOf("onedrive", { mode: "delegated" }, {}, [() => json({ value: [] })]);
  await assert.rejects(onedriveConnector.browse(graph.ctx, { siteId: "..", driveId: "" }), (err) => codeOf(err) === "SYNC_NOT_FOUND");
  const dav = contextOf("webdav", { flavor: "webdav", baseUrl: "https://dav.example.com/root", username: "u" }, { password: "p" }, [
    () => new Response('<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"></d:multistatus>', { status: 207 }),
  ]);
  await webdavConnector.browse(dav.ctx, { path: "/../../etc" });
  assert.equal(dav.calls[0]!.url, "https://dav.example.com/root/etc/");
  assert.equal(graph.calls.length, 0);
});

test("signed-in Confluence, GitHub, GitLab, and Notion connections send the OAuth token and Confluence goes through the Atlassian gateway", async () => {
  const cloudId = "11111111-aaaa-bbbb-cccc-000000000001";
  const gateway = `https://api.atlassian.com/ex/confluence/${cloudId}/wiki`;
  const confluence = contextOf(
    "confluence",
    { flavor: "cloud", cloudId, siteUrl: "https://acme.atlassian.net" },
    {},
    [
      (call) =>
        call.url.includes("cursor=abc")
          ? json({ results: [{ id: "12", title: "On call", version: { number: 1 } }], _links: { base: "https://acme.atlassian.net/wiki" } })
          : null,
      (call) =>
        call.url.startsWith(`${gateway}/rest/api/content?`)
          ? json({
              results: [{ id: "11", title: "Runbook", version: { number: 4 } }],
              _links: { base: "https://acme.atlassian.net/wiki", next: "/rest/api/content?spaceKey=ENG&cursor=abc" },
            })
          : null,
      (call) => (call.url === `${gateway}/rest/api/user/current` ? json({ displayName: "Anna" }) : null),
    ],
    { authType: "oauth" },
  );
  const listing = await listAll(confluenceConnector, confluence.ctx, { spaceKey: "ENG" });
  assert.deepEqual(
    listing.items.map((entry) => entry.externalId),
    ["11", "12"],
  );
  assert.ok(confluence.calls.every((call) => call.url.startsWith(gateway) && call.headers.authorization === "Bearer oauth-token"));
  assert.equal((await confluenceConnector.test(confluence.ctx)).account, "Anna");

  const github = contextOf(
    "git",
    { flavor: "github" },
    {},
    [(call) => (call.url === "https://api.github.com/user" ? json({ login: "anna" }) : null)],
    { authType: "oauth" },
  );
  await gitConnector.test(github.ctx);
  assert.equal(github.calls[0]!.headers.authorization, "Bearer oauth-token");
  const gitlab = contextOf(
    "git",
    { flavor: "gitlab", baseUrl: "https://git.example.com" },
    {},
    [(call) => (call.url === "https://git.example.com/api/v4/user" ? json({ username: "anna" }) : null)],
    { authType: "oauth" },
  );
  await gitConnector.test(gitlab.ctx);
  assert.equal(gitlab.calls[0]!.headers.authorization, "Bearer oauth-token");
  const notion = contextOf(
    "notion",
    {},
    {},
    [(call) => (call.url.endsWith("/users/me") ? json({ name: "Docs", bot: { workspace_name: "Acme" } }) : null)],
    { authType: "oauth" },
  );
  assert.equal((await notionConnector.test(notion.ctx)).detail, "Acme");
  assert.equal(notion.calls[0]!.headers.authorization, "Bearer oauth-token");
});
