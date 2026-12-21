import assert from "node:assert/strict";
import { test } from "bun:test";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { docsCrawlLimits, memoryDocsStore, runDocsCrawl } from "@/lib/mcp/docs-crawl";
import { readApiDocument } from "@/lib/mcp/openapi";
import type { McpDocsCrawlLimits, McpDocsRecord, McpDocsScope } from "@/types/mcp-docs";
import type { McpDocsLink, McpFetch } from "@/types/mcp";

type Seen = { url: string; headers: Record<string, string> };
type Answer = { status?: number; type?: string; body?: string | Uint8Array; headers?: [string, string][]; error?: Error };
type Route = Answer | ((seen: Seen, count: number) => Answer);

const ROOT = "https://docs.example.com";

function html(title: string, body: string, head = ""): string {
  return `<!doctype html><html><head><title>${title}</title>${head}</head><body>${body}</body></html>`;
}

function prose(topic: string): string {
  return `<p>${topic} explains how the service behaves, which limits apply, and how clients should react to every documented response.</p>`;
}

function fakeSite(routes: Record<string, Route>) {
  const seen: Seen[] = [];
  const counts = new Map<string, number>();
  const fetchImpl: McpFetch = async (url, init) => {
    const call = { url, headers: init.headers };
    seen.push(call);
    const target = new URL(url);
    const key = routes[`${target.origin}${target.pathname}${target.search}`]
      ? `${target.origin}${target.pathname}${target.search}`
      : `${target.origin}${target.pathname}`;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    const route = routes[key];
    const answer = typeof route === "function" ? route(call, count) : (route ?? { status: 404, body: "missing" });
    if (answer.error) throw answer.error;
    const status = answer.status ?? 200;
    const headers = new Headers(answer.headers ?? []);
    if (status < 300 && !headers.has("content-type")) headers.set("content-type", answer.type ?? "text/html; charset=utf-8");
    const body = status >= 300 && status < 400 ? null : (answer.body ?? "");
    return new Response(body as BodyInit | null, { status, headers });
  };
  return { fetchImpl, seen, urls: () => seen.map((call) => call.url) };
}

function link(url: string, change: Partial<McpDocsLink> = {}): McpDocsLink {
  return { url, internal: false, crawl: true, auth: "none", name: "", secret: "", ...change };
}

async function crawl(
  routes: Record<string, Route>,
  start: string | McpDocsLink[],
  options: { limits?: Partial<McpDocsCrawlLimits>; respectRobots?: boolean; scope?: McpDocsScope; signal?: AbortSignal } = {},
) {
  const site = fakeSite(routes);
  const store = memoryDocsStore();
  const sleeps: number[] = [];
  const links = typeof start === "string" ? [link(start)] : start;
  const outcome = await runDocsCrawl({
    config: {
      links,
      limits: docsCrawlLimits(options.limits),
      respectRobots: options.respectRobots ?? true,
      scope: options.scope ?? "prefix",
    },
    store,
    deps: {
      fetchFor: () => site.fetchImpl,
      now: Date.now,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0.5,
      documentText: null,
    },
    signal: options.signal ?? new AbortController().signal,
  });
  const row = (url: string) => store.rows.get(url) as McpDocsRecord | undefined;
  const rows = () => [...store.rows.values()] as McpDocsRecord[];
  return { outcome, store, row, rows, site, sleeps };
}

test("sitemap index files, gzip children and robots Sitemap lines reach pages nothing links to", async () => {
  const child = `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <url><loc>${ROOT}/docs/orphan.html</loc></url>
    <url><loc>${ROOT}/docs/other.html</loc></url>
    <url><loc>${ROOT}/blog/news.html</loc></url>
  </urlset>`;
  const { row, outcome } = await crawl(
    {
      [`${ROOT}/robots.txt`]: { type: "text/plain", body: `User-agent: *\nDisallow: /docs/private/\nSitemap: ${ROOT}/sitemap-index.xml` },
      [`${ROOT}/sitemap-index.xml`]: {
        type: "application/xml",
        body: `<sitemapindex><sitemap><loc>${ROOT}/sitemaps/docs.xml.gz</loc></sitemap></sitemapindex>`,
      },
      [`${ROOT}/sitemaps/docs.xml.gz`]: { type: "application/x-gzip", body: gzipSync(child) },
      [`${ROOT}/docs/index.html`]: {
        body: html("Docs", `<main><h1>Docs</h1>${prose("The start page")}<a href="private/secret.html">secret</a></main>`),
      },
      [`${ROOT}/docs/orphan.html`]: { body: html("Orphan", `<main><h1>Orphan</h1>${prose("The orphan page")}</main>`) },
      [`${ROOT}/docs/other.html`]: { body: html("Other", `<main><h1>Other</h1>${prose("The other page")}</main>`) },
    },
    `${ROOT}/docs/index.html`,
  );
  assert.equal(row(`${ROOT}/docs/orphan.html`)?.status, "indexed");
  assert.equal(row(`${ROOT}/docs/other.html`)?.status, "indexed");
  assert.equal(row(`${ROOT}/blog/news.html`), undefined);
  assert.ok(outcome.stats.outOfScope >= 1);
  assert.deepEqual([row(`${ROOT}/docs/private/secret.html`)?.status, row(`${ROOT}/docs/private/secret.html`)?.reason], ["skipped", "robots"]);
  assert.ok(outcome.stats.discovery.some((event) => event.source === "sitemap" && event.outcome === "found" && event.urls === 3));
});

test("llms.txt is indexed and every page it lists is crawled", async () => {
  const { row } = await crawl(
    {
      [`${ROOT}/llms.txt`]: {
        type: "text/plain",
        body: `# Example API\n\n> Ticket API docs.\n\n## Docs\n\n- [Tickets](${ROOT}/docs/tickets.md): ticket endpoints\n- [Users](/docs/users.md)\n`,
      },
      [`${ROOT}/docs/index.html`]: { body: html("Docs", `<main><h1>Docs</h1>${prose("Start")}</main>`) },
      [`${ROOT}/docs/tickets.md`]: { type: "text/markdown", body: "# Tickets\n\nGET /tickets lists tickets." },
      [`${ROOT}/docs/users.md`]: { type: "text/markdown", body: "# Users\n\nGET /users lists users." },
    },
    `${ROOT}/docs/index.html`,
  );
  assert.equal(row(`${ROOT}/llms.txt`)?.status, "indexed");
  assert.equal(row(`${ROOT}/docs/tickets.md`)?.title, "Tickets");
  assert.equal(row(`${ROOT}/docs/users.md`)?.status, "indexed");
});

test("a swagger-ui page leads to every spec of its urls config", async () => {
  const initializer = `window.onload = function() {
    window.ui = SwaggerUIBundle({
      urls: [{ url: "/specs/v1.json", name: "v1" }, { url: "/specs/v2.yaml", name: "v2" }],
      dom_id: "#swagger-ui",
      presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
    });
  };`;
  const v1 = JSON.stringify({
    openapi: "3.0.0",
    info: { title: "Tickets v1", version: "1" },
    paths: { "/tickets": { get: { responses: {} } } },
  });
  const v2 = "openapi: 3.1.0\ninfo:\n  title: Tickets v2\n  version: '2'\npaths:\n  /tickets:\n    get:\n      responses: {}\n";
  const { row, site } = await crawl(
    {
      [`${ROOT}/api/index.html`]: {
        body: html(
          "Swagger UI",
          '<div id="swagger-ui"></div><script src="./swagger-ui-bundle.js"></script><script src="./swagger-initializer.js"></script>',
        ),
      },
      [`${ROOT}/api/swagger-initializer.js`]: { type: "application/javascript", body: initializer },
      [`${ROOT}/api/swagger-ui-bundle.js`]: { type: "application/javascript", body: "var x = 1;" },
      [`${ROOT}/specs/v1.json`]: { type: "application/json", body: v1 },
      [`${ROOT}/specs/v2.yaml`]: { type: "application/yaml", body: v2 },
    },
    `${ROOT}/api/index.html`,
  );
  assert.equal(row(`${ROOT}/specs/v1.json`)?.kind, "spec");
  assert.equal(row(`${ROOT}/specs/v1.json`)?.title, "Tickets v1");
  assert.equal(row(`${ROOT}/specs/v2.yaml`)?.status, "indexed");
  assert.equal(row(`${ROOT}/api/swagger-initializer.js`)?.reason, "script_without_docs");
  assert.deepEqual([row(`${ROOT}/api/index.html`)?.status, row(`${ROOT}/api/index.html`)?.reason], ["skipped", "js_only"]);
  assert.ok(!site.urls().some((url) => url.endsWith("swagger-ui-bundle.js")));
});

const PROXMOX_SCHEMA = [
  {
    path: "/nodes",
    text: "nodes",
    leaf: 0,
    info: {
      GET: {
        method: "GET",
        name: "index",
        description: "Cluster node index.",
        parameters: { additionalProperties: 0 },
        returns: { type: "array" },
      },
    },
    children: [
      {
        path: "/nodes/{node}",
        text: "{node}",
        leaf: 0,
        info: {
          GET: {
            method: "GET",
            name: "index",
            description: "Node index.",
            parameters: {
              additionalProperties: 0,
              properties: { node: { type: "string", format: "pve-node", description: "The cluster node name." } },
            },
          },
        },
        children: [
          {
            path: "/nodes/{node}/qemu",
            text: "qemu",
            info: {
              GET: {
                method: "GET",
                name: "vmlist",
                description: "Virtual machine index (per node).",
                permissions: { description: "Only list VMs where you have VM.Audit permissons on /vms/<vmid>." },
                parameters: {
                  additionalProperties: 0,
                  properties: {
                    node: { type: "string", format: "pve-node", description: "The cluster node name." },
                    full: { type: "boolean", optional: 1, description: "Determine the full status of active VMs." },
                  },
                },
              },
              POST: {
                method: "POST",
                name: "create_vm",
                description: "Create or restore a virtual machine.",
                protected: 1,
                parameters: {
                  additionalProperties: 0,
                  properties: {
                    node: { type: "string", format: "pve-node" },
                    vmid: { type: "integer", minimum: 100, description: "The (unique) ID of the VM." },
                    name: { type: "string", optional: 1 },
                  },
                },
              },
            },
            leaf: 1,
          },
        ],
      },
    ],
  },
];

test("a Proxmox-style API viewer yields its apiSchema from apidoc.js as an OpenAPI document", async () => {
  const apidoc = `const apiSchema = ${JSON.stringify(PROXMOX_SCHEMA, null, 3)};\nlet method2cmd = { GET: 'get', POST: 'create' };\nExt.onReady(function() { Ext.create('PVE.ApiViewer', { schema: apiSchema }); });\n`;
  const { row, site } = await crawl(
    {
      [`${ROOT}/pve-docs/api-viewer/index.html`]: {
        body: html(
          "Proxmox VE API Documentation",
          "",
          '<link rel="stylesheet" href="extjs/theme-crisp/resources/theme-crisp-all.css"><script src="extjs/ext-all.js"></script><script src="apidoc.js"></script>',
        ),
      },
      [`${ROOT}/pve-docs/api-viewer/extjs/ext-all.js`]: { type: "application/javascript", body: "var Ext = {};" },
      [`${ROOT}/pve-docs/api-viewer/apidoc.js`]: { type: "application/javascript", body: apidoc },
    },
    `${ROOT}/pve-docs/api-viewer/index.html`,
  );
  const spec = row(`${ROOT}/pve-docs/api-viewer/apidoc.js`);
  assert.equal(spec?.status, "indexed");
  assert.equal(spec?.kind, "spec");
  assert.equal(spec?.reason, "converted_spec");
  const document = readApiDocument(spec!.text)!;
  const paths = document.paths as Record<string, Record<string, Record<string, unknown>>>;
  assert.deepEqual(Object.keys(paths), ["/nodes", "/nodes/{node}", "/nodes/{node}/qemu"]);
  assert.deepEqual(Object.keys(paths["/nodes/{node}/qemu"]!), ["get", "post"]);
  const list = paths["/nodes/{node}/qemu"]!.get!;
  assert.deepEqual(
    (list.parameters as { name: string; in: string; required: boolean }[]).map((param) => [param.name, param.in, param.required]),
    [
      ["node", "path", true],
      ["full", "query", false],
    ],
  );
  const create = paths["/nodes/{node}/qemu"]!.post!;
  const body = (create.requestBody as { content: Record<string, { schema: { required: string[] } }> }).content["application/json"]!.schema;
  assert.deepEqual(body.required, ["vmid"]);
  assert.match(String(list.description), /VM\.Audit/);
  assert.deepEqual(document.servers, [{ url: "/api2/json" }]);
  assert.ok(!site.urls().some((url) => url.endsWith("ext-all.js")));
  assert.equal(row(`${ROOT}/pve-docs/api-viewer/index.html`)?.reason, "js_only");
});

test("Docusaurus pages follow sidebar categories, collapsed groups, the next link and the local search index", async () => {
  const sidebar = `<nav class="menu thin-scrollbar"><ul class="theme-doc-sidebar-menu menu__list">
    <li class="menu__list-item"><a class="menu__link" href="/docs/intro">Intro</a></li>
    <li class="menu__list-item menu__list-item--collapsed"><div class="menu__list-item-collapsible"><a class="menu__link menu__link--sublist" href="/docs/api/">API</a></div>
      <ul class="menu__list" style="display:none"><li class="menu__list-item"><a class="menu__link" href="/docs/api/tickets">Tickets</a></li></ul></li>
  </ul></nav>`;
  const page = (title: string, body: string, next = "") =>
    html(
      `${title} | Example`,
      `<nav class="navbar"><a href="/">Home</a><a href="/blog">Blog</a></nav><div class="main-wrapper"><aside class="theme-doc-sidebar-container">${sidebar}</aside>
      <main><div class="row"><div class="col"><article><div class="theme-doc-markdown markdown"><header><h1>${title}</h1></header>${body}</div>
      <footer class="theme-doc-footer"><a href="https://github.com/x/edit">Edit this page</a></footer></article>
      ${next ? `<nav class="pagination-nav"><a class="pagination-nav__link pagination-nav__link--next" href="${next}"><div>Next</div></a></nav>` : ""}
      </div></div></main></div><footer class="footer">Copyright Example</footer>`,
      '<meta name="generator" content="Docusaurus v3.5.2">',
    );
  const { row } = await crawl(
    {
      [`${ROOT}/docs/intro`]: {
        body: page(
          "Intro",
          `${prose("Intro")}<h2 class="anchor anchorWithStickyNavbar" id="install">Install<a href="#install" class="hash-link" aria-label="Direct link to Install">&#8203;</a></h2>
          <div class="language-bash codeBlockContainer"><div class="codeBlockContent"><pre class="prism-code language-bash"><code><span class="token-line">npm install example</span></code></pre></div></div>
          <div class="tabs-container"><div role="tabpanel">Shown panel</div><div role="tabpanel" hidden="">Hidden panel text</div></div>`,
          "/docs/api/",
        ),
      },
      [`${ROOT}/docs/api/`]: { body: page("API", prose("API overview")) },
      [`${ROOT}/docs/api/tickets`]: { body: page("Tickets", prose("Tickets")) },
      [`${ROOT}/search-index.json`]: {
        type: "application/json",
        body: JSON.stringify([{ documents: [{ i: 1, t: "Webhooks", u: "/docs/webhooks", b: [] }], index: {} }]),
      },
      [`${ROOT}/docs/webhooks`]: { body: page("Webhooks", prose("Webhooks")) },
    },
    `${ROOT}/docs/intro`,
    { scope: "site" },
  );
  const intro = row(`${ROOT}/docs/intro`)!;
  assert.equal(intro.status, "indexed");
  assert.match(intro.text, /^# Intro \{#intro\}/);
  assert.match(intro.text, /## Install \{#install\}/);
  assert.match(intro.text, /```bash\nnpm install example\n```/);
  assert.match(intro.text, /Hidden panel text/);
  assert.doesNotMatch(intro.text, /Edit this page|Copyright|Blog|\u200b/);
  assert.equal(row(`${ROOT}/docs/api/`)?.status, "indexed");
  assert.equal(row(`${ROOT}/docs/api/tickets`)?.status, "indexed");
  assert.equal(row(`${ROOT}/docs/webhooks`)?.status, "indexed");
});

test("MkDocs search_index.json and Sphinx searchindex.js list every page of the build", async () => {
  const mkdocs = await crawl(
    {
      [`${ROOT}/guide/index.html`]: {
        body: html(
          "Guide",
          `<div class="md-container"><nav class="md-sidebar"><a href="setup/">Setup</a></nav><div class="md-content"><article class="md-content__inner md-typeset"><h1 id="guide">Guide<a class="headerlink" href="#guide">¶</a></h1>${prose("Guide")}</article></div></div>`,
        ),
      },
      [`${ROOT}/guide/search/search_index.json`]: {
        type: "application/json",
        body: JSON.stringify({
          config: {},
          docs: [
            { location: "", title: "Guide" },
            { location: "reference/tokens/#create", title: "Tokens" },
          ],
        }),
      },
      [`${ROOT}/guide/reference/tokens/`]: {
        body: html("Tokens", `<div class="md-content"><article><h1 id="tokens">Tokens</h1>${prose("Tokens")}</article></div>`),
      },
      [`${ROOT}/guide/setup/`]: {
        body: html("Setup", `<div class="md-content"><article><h1 id="setup">Setup</h1>${prose("Setup")}</article></div>`),
      },
    },
    `${ROOT}/guide/index.html`,
  );
  assert.equal(mkdocs.row(`${ROOT}/guide/reference/tokens/`)?.status, "indexed");
  assert.equal(mkdocs.row(`${ROOT}/guide/setup/`)?.status, "indexed");
  assert.doesNotMatch(mkdocs.row(`${ROOT}/guide/index.html`)!.text, /¶/);
  const sphinx = await crawl(
    {
      [`${ROOT}/manual/index.html`]: {
        body: html(
          "Manual",
          `<div class="document"><div class="body" role="main"><section id="manual"><h1>Manual<a class="headerlink" href="#manual">¶</a></h1>${prose("Manual")}</section></div></div><div class="sphinxsidebar"><a href="genindex.html">Index</a></div>`,
        ),
      },
      [`${ROOT}/manual/searchindex.js`]: {
        type: "application/javascript",
        body: `Search.setIndex({"alltitles": {}, "docnames": ["index", "api/rest"], "envversion": {}, "filenames": ["index.rst", "api/rest.rst"], "titles": ["Manual", "REST"]})`,
      },
      [`${ROOT}/manual/api/rest.html`]: {
        body: html("REST", `<div class="body" role="main"><section id="rest"><h1>REST</h1>${prose("REST")}</section></div>`),
      },
    },
    `${ROOT}/manual/index.html`,
  );
  assert.equal(sphinx.row(`${ROOT}/manual/api/rest.html`)?.status, "indexed");
  assert.match(sphinx.row(`${ROOT}/manual/index.html`)!.text, /^# Manual \{#manual\}/);
  assert.equal(sphinx.row(`${ROOT}/manual/genindex.html`)?.reason, "not_found");
});

test("rel=next pagination is followed without spending depth and query strings are normalized", async () => {
  const listing = (page: number) =>
    html(
      `Changelog ${page}`,
      `<main><h1>Changelog page ${page}</h1>${prose(`Release notes page ${page}`)}</main>${page < 3 ? `<a rel="next" href="/docs/changelog?utm_source=x&page=${page + 1}">Older</a>` : ""}`,
    );
  const { row } = await crawl(
    {
      [`${ROOT}/docs/changelog`]: { body: listing(1) },
      [`${ROOT}/docs/changelog?page=2`]: { body: listing(2) },
      [`${ROOT}/docs/changelog?page=3`]: { body: listing(3) },
    },
    `${ROOT}/docs/changelog`,
    { limits: { depth: 1 } },
  );
  assert.equal(row(`${ROOT}/docs/changelog?page=2`)?.depth, 0);
  assert.equal(row(`${ROOT}/docs/changelog?page=3`)?.status, "indexed");
});

test("429 with Retry-After and 503 are retried; persistent failures are recorded with a reason", async () => {
  const { row, sleeps } = await crawl(
    {
      [`${ROOT}/docs/index.html`]: {
        body: html(
          "Docs",
          `<main><h1>Docs</h1>${prose("Start")}<a href="busy.html">busy</a><a href="flaky.html">flaky</a><a href="down.html">down</a><a href="slow.html">slow</a><a href="gone.html">gone</a><a href="locked.html">locked</a></main>`,
        ),
      },
      [`${ROOT}/docs/busy.html`]: (_, count) =>
        count === 1 ? { status: 429, headers: [["retry-after", "7"]] } : { body: html("Busy", `<main><h1>Busy</h1>${prose("Busy")}</main>`) },
      [`${ROOT}/docs/flaky.html`]: (_, count) =>
        count < 3 ? { status: 503 } : { body: html("Flaky", `<main><h1>Flaky</h1>${prose("Flaky")}</main>`) },
      [`${ROOT}/docs/down.html`]: { status: 502 },
      [`${ROOT}/docs/slow.html`]: { error: new DOMException("The operation timed out.", "TimeoutError") },
      [`${ROOT}/docs/gone.html`]: { status: 410 },
      [`${ROOT}/docs/locked.html`]: { status: 403 },
    },
    `${ROOT}/docs/index.html`,
  );
  assert.deepEqual([row(`${ROOT}/docs/busy.html`)?.status, row(`${ROOT}/docs/busy.html`)?.attempts], ["indexed", 2]);
  assert.ok(sleeps.some((ms) => ms >= 7_000 && ms <= 7_250));
  assert.deepEqual([row(`${ROOT}/docs/flaky.html`)?.status, row(`${ROOT}/docs/flaky.html`)?.attempts], ["indexed", 3]);
  assert.deepEqual(
    [row(`${ROOT}/docs/down.html`)?.status, row(`${ROOT}/docs/down.html`)?.reason, row(`${ROOT}/docs/down.html`)?.attempts],
    ["failed", "server_error", 4],
  );
  assert.deepEqual([row(`${ROOT}/docs/slow.html`)?.status, row(`${ROOT}/docs/slow.html`)?.reason], ["failed", "timeout"]);
  assert.deepEqual([row(`${ROOT}/docs/gone.html`)?.status, row(`${ROOT}/docs/gone.html`)?.reason], ["failed", "not_found"]);
  assert.deepEqual([row(`${ROOT}/docs/locked.html`)?.status, row(`${ROOT}/docs/locked.html`)?.reason], ["failed", "auth_required"]);
});

test("a Retry-After longer than the retry ceiling fails the page as rate limited instead of waiting", async () => {
  const { row } = await crawl(
    {
      [`${ROOT}/docs/index.html`]: { body: html("Docs", `<main><h1>Docs</h1>${prose("Start")}<a href="later.html">later</a></main>`) },
      [`${ROOT}/docs/later.html`]: { status: 429, headers: [["retry-after", "3600"]] },
    },
    `${ROOT}/docs/index.html`,
  );
  assert.deepEqual([row(`${ROOT}/docs/later.html`)?.status, row(`${ROOT}/docs/later.html`)?.reason], ["failed", "rate_limited"]);
});

test("login walls are reported per page and on the start page as an auth error", async () => {
  const wall = html(
    "Sign in",
    '<form action="/login" method="post"><input name="user"><input type="password" name="password"><button>Sign in</button></form>',
  );
  const inner = await crawl(
    {
      [`${ROOT}/docs/index.html`]: { body: html("Docs", `<main><h1>Docs</h1>${prose("Start")}<a href="members.html">members</a></main>`) },
      [`${ROOT}/docs/members.html`]: { status: 302, headers: [["location", "/login?next=/docs/members.html"]] },
      [`${ROOT}/login`]: { body: wall },
    },
    `${ROOT}/docs/index.html`,
    { scope: "site" },
  );
  assert.deepEqual([inner.row(`${ROOT}/docs/members.html`)?.status, inner.row(`${ROOT}/docs/members.html`)?.reason], ["skipped", "login_wall"]);
  assert.equal(inner.outcome.stats.loginWalls, 1);
  const start = await crawl({ [`${ROOT}/docs/index.html`]: { body: wall } }, `${ROOT}/docs/index.html`);
  assert.deepEqual(start.outcome.startErrors, ["MCP_BUILDER_FETCH_AUTH"]);
  assert.equal(start.outcome.indexed, 0);
});

test("JS app shells recover text from __NEXT_DATA__ and are reported as js_only when nothing is embedded", async () => {
  const nextData = {
    props: {
      pageProps: {
        title: "Create a ticket",
        content: "Creates a ticket in the queue. Send the subject and the requester, the API answers with the new ticket id.",
        sidebar: [
          { title: "Tickets", href: "/docs/tickets" },
          { title: "Users", href: "/docs/users" },
        ],
      },
    },
    page: "/docs/[slug]",
    buildId: "abc",
  };
  const { row } = await crawl(
    {
      [`${ROOT}/docs/create`]: {
        body: html(
          "Create a ticket",
          `<div id="__next"></div><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script><script src="/_next/static/chunks/main.js"></script>`,
        ),
      },
      [`${ROOT}/docs/tickets`]: {
        body: html("Tickets", `<div id="root"></div><script src="/static/js/main.123.js"></script>`),
      },
      [`${ROOT}/docs/users`]: { body: html("Users", `<main><h1>Users</h1>${prose("Users")}</main>`) },
      [`${ROOT}/static/js/main.123.js`]: { type: "application/javascript", body: "console.log(1)" },
    },
    `${ROOT}/docs/create`,
    { scope: "site" },
  );
  const create = row(`${ROOT}/docs/create`)!;
  assert.deepEqual([create.status, create.reason], ["indexed", "embedded_data"]);
  assert.match(create.text, /Creates a ticket in the queue/);
  assert.deepEqual([row(`${ROOT}/docs/tickets`)?.status, row(`${ROOT}/docs/tickets`)?.reason], ["skipped", "js_only"]);
  assert.equal(row(`${ROOT}/docs/users`)?.status, "indexed");
});

test("the page limit stops fetching and records every remaining page as skipped with page_limit", async () => {
  const routes: Record<string, Route> = {
    [`${ROOT}/docs/index.html`]: {
      body: html(
        "Docs",
        `<main><h1>Docs</h1>${prose("Start")}${Array.from({ length: 8 }, (_, at) => `<a href="p${at}.html">p${at}</a>`).join("")}</main>`,
      ),
    },
  };
  for (let at = 0; at < 8; at += 1)
    routes[`${ROOT}/docs/p${at}.html`] = { body: html(`P${at}`, `<main><h1>Page ${at}</h1>${prose(`Page ${at}`)}</main>`) };
  const { rows, outcome } = await crawl(routes, `${ROOT}/docs/index.html`, { limits: { pages: 3 } });
  const pages = rows().filter((entry) => /\/p\d\.html$/.test(entry.url));
  assert.equal(pages.length, 8);
  assert.equal(pages.filter((entry) => entry.status === "indexed").length, 2);
  assert.equal(pages.filter((entry) => entry.reason === "page_limit").length, 6);
  assert.equal(outcome.stats.truncated, "pages");
  assert.equal(outcome.stats.reasons.page_limit, 6);
});

test("compressed bodies, legacy charsets, duplicates, canonical copies and documents are handled", async () => {
  const latin = Buffer.from(
    html("Umlaut", "<main><h1>Größe</h1><p>Die Größe des Tickets wird in Bytes gemessen und gilt für jede Anfrage.</p></main>"),
    "latin1",
  );
  const same = `<main><h1>Same</h1>${prose("Same text")}</main>`;
  const { row } = await crawl(
    {
      [`${ROOT}/docs/index.html`]: {
        body: gzipSync(
          html(
            "Docs",
            `<main><h1>Docs</h1>${prose("Start")}<a href="br.html">br</a><a href="latin.html">latin</a><a href="a.html">a</a><a href="b.html">b</a><a href="guide.pdf">pdf</a><a href="print.html">print</a></main>`,
          ),
        ),
        headers: [["content-encoding", "gzip"]],
      },
      [`${ROOT}/docs/br.html`]: {
        body: brotliCompressSync(html("Brotli", `<main><h1>Brotli</h1>${prose("Brotli")}</main>`)),
        headers: [["content-encoding", "br"]],
      },
      [`${ROOT}/docs/latin.html`]: { type: "text/html; charset=iso-8859-1", body: latin },
      [`${ROOT}/docs/a.html`]: { body: html("A", same) },
      [`${ROOT}/docs/b.html`]: { body: html("B", same) },
      [`${ROOT}/docs/guide.pdf`]: { type: "application/pdf", body: Buffer.from("%PDF-1.4 fake") },
      [`${ROOT}/docs/print.html`]: {
        body: html("Print", `<main><h1>Brotli</h1>${prose("Brotli")} print</main>`, `<link rel="canonical" href="${ROOT}/docs/br.html">`),
      },
    },
    `${ROOT}/docs/index.html`,
  );
  assert.equal(row(`${ROOT}/docs/index.html`)?.status, "indexed");
  assert.equal(row(`${ROOT}/docs/br.html`)?.status, "indexed");
  assert.match(row(`${ROOT}/docs/latin.html`)!.text, /Die Größe des Tickets/);
  const pair = [row(`${ROOT}/docs/a.html`)!, row(`${ROOT}/docs/b.html`)!];
  assert.deepEqual(pair.map((entry) => entry.status).sort(), ["indexed", "skipped"]);
  assert.ok(pair.some((entry) => entry.reason === "duplicate"));
  assert.deepEqual(
    [row(`${ROOT}/docs/guide.pdf`)?.status, row(`${ROOT}/docs/guide.pdf`)?.reason, row(`${ROOT}/docs/guide.pdf`)?.kind],
    ["skipped", "needs_ocr", "file"],
  );
  assert.ok(["duplicate_canonical", ""].includes(row(`${ROOT}/docs/print.html`)!.reason));
});

test("embedded specs in Redoc and ReadMe style pages are stored once", async () => {
  const spec = { openapi: "3.0.0", info: { title: "Pets", version: "1" }, paths: { "/pets": { get: { responses: {} } } } };
  const redoc = html(
    "Pets API",
    `<redoc spec-url="openapi.yaml"></redoc><div id="redoc"></div><script>const __redoc_state = ${JSON.stringify({ menu: { activeItemIdx: -1 }, spec: { data: spec } })};</script>`,
  );
  const { rows, row } = await crawl(
    {
      [`${ROOT}/reference/index.html`]: { body: `${redoc}<a href="other.html">other</a>` },
      [`${ROOT}/reference/other.html`]: { body: redoc },
      [`${ROOT}/reference/openapi.yaml`]: { status: 404 },
    },
    `${ROOT}/reference/index.html`,
  );
  const specs = rows().filter((entry) => entry.kind === "spec" && entry.status === "indexed");
  assert.equal(specs.length, 1);
  assert.equal(specs[0]!.title, "Pets");
  assert.equal(row(`${ROOT}/reference/openapi.yaml`)?.reason, "not_found");
});

test("cancelling stops the crawl and records the queued pages as cancelled", async () => {
  const controller = new AbortController();
  const routes: Record<string, Route> = {
    [`${ROOT}/docs/index.html`]: () => {
      controller.abort();
      return { body: html("Docs", `<main><h1>Docs</h1>${prose("Start")}<a href="a.html">a</a><a href="b.html">b</a></main>`) };
    },
  };
  const { outcome, rows } = await crawl(routes, `${ROOT}/docs/index.html`, { signal: controller.signal });
  assert.equal(outcome.stopped, "cancelled");
  assert.ok(rows().every((entry) => entry.status !== ("queued" as never)));
});

test("a crawl resumes from persisted queued rows without discovering again", async () => {
  const site = fakeSite({
    [`${ROOT}/docs/left.html`]: { body: html("Left", `<main><h1>Left</h1>${prose("Left")}</main>`) },
  });
  const store = memoryDocsStore();
  await store.enqueue([{ url: `${ROOT}/docs/left.html`, depth: 1, via: "sitemap", kind: "page", role: "page", site: 0 }]);
  await store.settle([
    {
      url: `${ROOT}/docs/index.html`,
      title: "Docs",
      status: "indexed",
      reason: "",
      kind: "page",
      text: "# Docs",
      bytes: 10,
      contentHash: "x",
      depth: 0,
      attempts: 1,
      fetchedAt: new Date(),
    },
  ]);
  store.stats = { ...(await import("@/lib/mcp/docs-crawl")).emptyDocsStats(), discovered: true };
  await runDocsCrawl({
    config: { links: [link(`${ROOT}/docs/index.html`)], limits: docsCrawlLimits(), respectRobots: false, scope: "prefix" },
    store,
    deps: { fetchFor: () => site.fetchImpl, now: Date.now, sleep: async () => {}, random: () => 0.5, documentText: null },
    signal: new AbortController().signal,
  });
  assert.equal((store.rows.get(`${ROOT}/docs/left.html`) as McpDocsRecord).status, "indexed");
  assert.ok(!site.urls().some((url) => url.endsWith("/docs/index.html") || url.includes("sitemap")));
});

test("credentials never reach stored text and only go to the docs site", async () => {
  const token = ["tok", "en-", "abcdef123456"].join("");
  const { row, site } = await crawl(
    {
      [`${ROOT}/docs/index.html`]: {
        body: html(
          "Docs",
          `<main><h1>Docs</h1><p>Your key is ${token} and stays private for every request you make here.</p><a href="https://cdn.example.org/x.html">cdn</a></main>`,
        ),
      },
    },
    [link(`${ROOT}/docs/index.html`, { auth: "bearer", secret: token })],
  );
  assert.doesNotMatch(row(`${ROOT}/docs/index.html`)!.text, new RegExp(token));
  assert.ok(site.seen.every((call) => new URL(call.url).host === "docs.example.com"));
});
