import assert from "node:assert/strict";
import { test } from "bun:test";
import { docsSections, endpointHints, parseDocsHtml, sectionText } from "@/lib/mcp/docs-content";
import {
  apiTree,
  embeddedJson,
  harvestEmbedded,
  llmsLinks,
  probeFolders,
  searchIndexUrls,
  specUrlsInText,
  specsIn,
} from "@/lib/mcp/docs-discovery";

const BASE = new URL("https://docs.example.com/reference/index.html");

function hintOf(markdown: string, method: string, path: string) {
  return endpointHints(markdown, BASE.href).find((hint) => hint.method === method && hint.path === path);
}

test("Slate-style one page reference: per endpoint sections, curl and HTTP request hints with their parameter tables", () => {
  const html = `<!doctype html><html><head><title>API Reference</title></head><body class="index">
    <div class="toc-wrapper"><ul id="toc"><li><a href="#kittens" class="toc-h1">Kittens</a></li></ul></div>
    <div class="page-wrapper"><div class="dark-box"></div><div class="content">
      <h1 id="kittens">Kittens</h1>
      <h2 id="get-all-kittens">Get All Kittens</h2>
      <pre class="highlight shell tab-shell"><code>curl <span class="s2">"http://example.com/api/kittens"</span> <span class="se">\\</span>
  -H <span class="s2">"Authorization: meowmeowmeow"</span></code></pre>
      <p>This endpoint retrieves all kittens.</p>
      <h3 id="http-request">HTTP Request</h3>
      <p><code>GET http://example.com/api/kittens</code></p>
      <h3 id="query-parameters">Query Parameters</h3>
      <table><thead><tr><th>Parameter</th><th>Default</th><th>Description</th></tr></thead>
      <tbody><tr><td>include_cats</td><td>false</td><td>If set to true, the result will also include cats.</td></tr>
      <tr><td>available</td><td>true</td><td>If set to false, the result will include kittens that have already been adopted.</td></tr></tbody></table>
      <h2 id="get-a-specific-kitten">Get a Specific Kitten</h2>
      <h3 id="http-request-2">HTTP Request</h3>
      <p><code>GET http://example.com/kittens/&lt;ID&gt;</code></p>
      <h3 id="url-parameters">URL Parameters</h3>
      <table><thead><tr><th>Parameter</th><th>Description</th></tr></thead><tbody><tr><td>ID</td><td>The ID of the kitten to retrieve</td></tr></tbody></table>
    </div></div></body></html>`;
  const page = parseDocsHtml(html, BASE);
  assert.doesNotMatch(page.markdown, /toc-h1|\[Kittens\]/);
  assert.match(page.markdown, /```shell\ncurl "http:\/\/example\.com\/api\/kittens" \\\n {2}-H "Authorization: meowmeowmeow"\n```/);
  assert.match(page.markdown, /\| Parameter \| Default \| Description \|\n\| --- \| --- \| --- \|\n\| include_cats \| false \| If set to true/);
  const sections = docsSections(page.markdown);
  assert.deepEqual(
    sections.map((section) => [section.anchor, section.level]),
    [
      ["kittens", 1],
      ["get-all-kittens", 2],
      ["http-request", 3],
      ["query-parameters", 3],
      ["get-a-specific-kitten", 2],
      ["http-request-2", 3],
      ["url-parameters", 3],
    ],
  );
  assert.deepEqual(sections[2]!.trail, ["Kittens", "Get All Kittens"]);
  const all = hintOf(page.markdown, "GET", "/api/kittens")!;
  assert.equal(all.host, "example.com");
  assert.equal(all.anchor, "get-all-kittens");
  assert.deepEqual(
    all.params.map((param) => [param.name, param.location]),
    [
      ["include_cats", "query"],
      ["available", "query"],
    ],
  );
  const one = hintOf(page.markdown, "GET", "/kittens/{ID}")!;
  assert.equal(one.anchor, "get-a-specific-kitten");
  assert.deepEqual(
    one.params.map((param) => [param.name, param.location, param.required]),
    [["ID", "path", true]],
  );
  assert.match(sectionText(page.markdown, "get-a-specific-kitten")!, /URL Parameters/);
});

test("ReadMe-style endpoint pages: lowercase method badge, path with :params, parameter table with required column", () => {
  const html = `<html><head><title>Update a pet</title></head><body>
    <div class="rm-Sidebar hub-sidebar"><a href="/reference/list-pets">list pets</a></div>
    <main class="rm-Guides"><header id="content-head"><h1>Update a pet</h1>
      <div class="rm-APISectionHeader"><span class="APIMethod APIMethod_put">put</span> <span class="rm-APIPath">https://api.petstore.io/v2/pets/:petId</span></div></header>
      <div class="markdown-body"><p>Updates the name and tags of an existing pet in the store.</p>
      <h2 class="heading heading-2 header-scroll"><div class="heading-anchor anchor waypoint" id="path-params"></div><div class="heading-text">Path Params</div><a href="#path-params" class="heading-anchor-icon fa fa-anchor"></a></h2>
      <table><tr><th>Name</th><th>Type</th><th>Required</th><th>Description</th></tr>
      <tr><td><code>petId</code></td><td>string</td><td>yes</td><td>Id of the pet.</td></tr></table>
      <h2><div class="heading-anchor" id="body-params"></div>Body Params</h2>
      <table><tr><th>Field</th><th>Type</th><th>Description</th></tr>
      <tr><td>name</td><td>string</td><td>New pet name (required).</td></tr><tr><td>tags</td><td>array of strings</td><td>Optional tags.</td></tr></table>
      </div></main><footer class="rm-Footer">Powered by docs</footer></body></html>`;
  const page = parseDocsHtml(html, new URL("https://docs.petstore.io/reference/update-pet"));
  assert.match(page.markdown, /## Path Params \{#path-params\}/);
  assert.doesNotMatch(page.markdown, /Powered by|list pets/);
  assert.deepEqual(
    page.nav.map((url) => url.pathname),
    ["/reference/list-pets"],
  );
  const hint = endpointHints(page.markdown, "https://docs.petstore.io/reference/update-pet").find((entry) => entry.method === "PUT")!;
  assert.equal(hint.path, "/v2/pets/{petId}");
  assert.equal(hint.host, "api.petstore.io");
  assert.deepEqual(
    hint.params.map((param) => [param.name, param.type, param.required, param.location]),
    [
      ["petId", "string", true, "path"],
      ["name", "string", true, "body"],
      ["tags", "array of strings", false, "body"],
    ],
  );
});

test("table cells escape backslashes and pipes so parameter hints read them back unchanged", () => {
  const html = `<html><body><main><h1>Export</h1><p>POST /v1/exports</p>
    <h2>Body Params</h2>
    <table><tr><th>Name</th><th>Type</th><th>Description</th></tr>
    <tr><td>folder</td><td>string</td><td>Target such as C:\\exports\\</td></tr>
    <tr><td>format</td><td>string | null</td><td>One of csv|json, or a literal \\| sequence.</td></tr></table>
    </main></body></html>`;
  const page = parseDocsHtml(html, new URL("https://docs.example.com/reference/export"));
  assert.ok(page.markdown.includes("| folder | string | Target such as C:\\\\exports\\\\ |"));
  assert.ok(page.markdown.includes("| format | string \\| null | One of csv\\|json, or a literal \\\\\\| sequence. |"));
  const hint = endpointHints(page.markdown, "https://docs.example.com/reference/export").find((entry) => entry.method === "POST")!;
  assert.deepEqual(
    hint.params.map((param) => [param.name, param.type, param.description]),
    [
      ["folder", "string", "Target such as C:\\exports\\"],
      ["format", "string | null", "One of csv|json, or a literal \\| sequence."],
    ],
  );
});

test("Sphinx httpdomain: definition list entries with (param) paths and field lists become hints", () => {
  const html = `<html><body><div class="sphinxsidebar"><a href="genindex.html">Index</a></div>
    <div class="document"><div class="body" role="main"><section id="nodes-api"><h1>Nodes API<a class="headerlink" href="#nodes-api">¶</a></h1>
    <dl class="http get"><dt class="sig sig-object http" id="get--api2-json-nodes-(node)-status"><span class="sig-name descname">GET </span><span class="sig-name descname">/api2/json/nodes/(node)/status</span></dt>
    <dd><p>Read node status.</p><dl class="field-list simple"><dt class="field-odd">Parameters</dt><dd class="field-odd"><ul class="simple">
    <li><p><strong>node</strong> (<em>string</em>) – The cluster node name.</p></li></ul></dd></dl></dd></dl>
    <div class="highlight-http notranslate"><div class="highlight"><pre><span></span><span class="nf">POST</span> <span class="nn">/api2/json/nodes/pve1/qemu</span> <span class="kr">HTTP</span><span class="o">/</span><span class="m">1.1</span>
Host: pve.example.com</pre></div></div>
    </section></div></div></body></html>`;
  const page = parseDocsHtml(html, new URL("https://pve.example.com/docs/api.html"));
  assert.match(page.markdown, /^# Nodes API \{#nodes-api\}/);
  assert.match(page.markdown, /```http\nPOST \/api2\/json\/nodes\/pve1\/qemu HTTP\/1\.1\nHost: pve\.example\.com\n```/);
  const status = endpointHints(page.markdown, "https://pve.example.com/docs/api.html").find((hint) => hint.method === "GET")!;
  assert.equal(status.path, "/api2/json/nodes/{node}/status");
  assert.deepEqual(
    status.params.map((param) => [param.name, param.location]),
    [["node", "path"]],
  );
  const create = endpointHints(page.markdown, "https://pve.example.com/docs/api.html").find((hint) => hint.method === "POST")!;
  assert.deepEqual([create.path, create.source], ["/api2/json/nodes/pve1/qemu", "http"]);
});

test("MkDocs and Docusaurus pages: chrome removed, admonitions and definition lists kept, anchors from ids", () => {
  const mkdocs = `<html><body><header class="md-header"><a href="/">Site</a></header><div class="md-container"><nav class="md-nav md-sidebar"><a href="../">Up</a></nav>
    <div class="md-content" data-md-component="content"><article class="md-content__inner md-typeset">
    <h1 id="tokens">Tokens<a class="headerlink" href="#tokens" title="Permanent link">¶</a></h1>
    <div class="admonition warning"><p class="admonition-title">Warning</p><p>Tokens expire after 30 days.</p></div>
    <dl><dt><code>scope</code></dt><dd>Space separated scopes, required.</dd><dt><code>ttl</code></dt><dd>(integer) Lifetime in seconds, optional.</dd></dl>
    <h2 id="create-a-token">Create a token</h2><p><code>POST /api/tokens</code></p>
    <div class="language-json highlight"><pre><span></span><code>{"scope": "read"}</code></pre></div>
    </article></div><footer class="md-footer"><a class="md-footer__link md-footer__link--next" href="../users/">Next</a></footer></div></body></html>`;
  const page = parseDocsHtml(mkdocs, new URL("https://docs.example.com/guide/tokens/"));
  assert.doesNotMatch(page.markdown, /Site|Up\b|¶|Permanent link/);
  assert.match(page.markdown, /Tokens expire after 30 days/);
  assert.match(page.markdown, /\*\*`scope`\*\*\n: Space separated scopes, required\./);
  assert.match(page.markdown, /```json\n\{"scope": "read"\}\n```/);
  assert.deepEqual(
    page.next.map((url) => url.pathname),
    ["/guide/users/"],
  );
  const hint = endpointHints(page.markdown, "https://docs.example.com/guide/tokens/")[0]!;
  assert.deepEqual([hint.method, hint.path, hint.anchor], ["POST", "/api/tokens", "create-a-token"]);
});

test("an app shell without content is flagged and its spec attributes, scripts and embedded state are exposed", () => {
  const html = `<html><head><title>API</title><script src="/assets/index-8f3a.js" type="module"></script></head>
    <body><div id="app"></div><rapi-doc spec-url="/openapi/v1.json"></rapi-doc>
    <script>window.__INITIAL_STATE__ = {"docs":[{"title":"Create user","body":"Creates a user account and sends the invitation mail to the address."}]};</script></body></html>`;
  const page = parseDocsHtml(html, new URL("https://app.example.com/docs/"));
  assert.equal(page.jsShell, true);
  assert.deepEqual(
    page.specs.map((url) => url.pathname),
    ["/openapi/v1.json"],
  );
  assert.deepEqual(
    page.scripts.map((url) => url.pathname),
    ["/assets/index-8f3a.js"],
  );
  const values = page.embedded.flatMap((body) => embeddedJson(body));
  assert.match(harvestEmbedded(values, new URL("https://app.example.com/docs/")).text, /Creates a user account/);
});

test("discovery helpers: llms links, spec strings in bundles, search indexes, probe folders and API trees", () => {
  assert.deepEqual(
    llmsLinks('- [A](/docs/a.md)\n- [B](https://docs.example.com/docs/b.md "B")\nSee https://docs.example.com/c.', BASE).map(
      (url) => url.pathname,
    ),
    ["/docs/a.md", "/docs/b.md", "/c"],
  );
  assert.deepEqual(
    specUrlsInText('Redoc.init("./spec/openapi.yaml"); const x = { specUrl: "/v3/api-docs" }; fetch("/app.css")', BASE).map(
      (url) => url.pathname,
    ),
    ["/reference/spec/openapi.yaml", "/v3/api-docs"],
  );
  assert.deepEqual(
    searchIndexUrls(
      JSON.stringify({ docs: [{ location: "" }, { location: "api/#auth" }] }),
      new URL("https://docs.example.com/site/search/search_index.json"),
    ).map((url) => url.pathname),
    ["/site/", "/site/api/"],
  );
  assert.deepEqual(probeFolders(new URL("https://h.example.com/a/b/c/page.html")), ["/a/b/c/", "/a/b/", "/a/", "/"]);
  assert.equal(apiTree([{ path: "/x", text: "x" }]), null);
  assert.equal(specsIn({ wrapper: { spec: { swagger: "2.0", paths: {} } } }, "t").length, 1);
});
