import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  buildHostedRequest,
  callHosted,
  hostedSpec,
  hostedStructured,
  mcpOutputSchema,
  projectionArg,
  renderHostedRequest,
  toolSpecOf,
} from "@/lib/mcp/hosted";
import { forgetAllHostedSessions } from "@/lib/mcp/hosted-session";
import { hostedServerSchema, hostedSessionSchema, hostedToolSchema } from "@/schemas/mcp";
import type { JsonMap } from "@/types/gateway";
import type { HostedFilePart, HostedSessionLogin, HostedTool, McpFetch, McpHostedAuth } from "@/types/mcp";

const BASE = "https://api.example.com/v1";
const NO_AUTH: McpHostedAuth = { headers: {}, query: {} };

type Sent = { url: string; method: string; headers: Record<string, string>; body?: string; bytes?: Uint8Array };

function tool(change: Partial<HostedTool>): HostedTool {
  return {
    name: "op",
    title: "",
    description: "",
    action: "read",
    method: "GET",
    path: "/items",
    query: [],
    inputSchema: { type: "object", properties: {} },
    ...change,
  };
}

function props(...names: string[]): JsonMap {
  return { type: "object", properties: Object.fromEntries(names.map((name) => [name, {}])) };
}

function recorder(
  reply: (sent: Sent, index: number) => Response = () => new Response("{}", { headers: { "content-type": "application/json" } }),
) {
  const calls: Sent[] = [];
  const fetchImpl: McpFetch = async (url, init) => {
    const sent = { url, method: init.method, headers: init.headers, body: init.body, bytes: init.bytes };
    calls.push(sent);
    return reply(sent, calls.length - 1);
  };
  return { calls, fetchImpl };
}

function json(value: unknown, headers: Record<string, string> = {}, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });
}

function call(
  spec: { tools: HostedTool[]; headers?: Record<string, string>; session?: HostedSessionLogin },
  name: string,
  args: JsonMap,
  fetchImpl: McpFetch,
  auth = NO_AUTH,
  files?: { read(id: string): Promise<HostedFilePart | null>; store(file: HostedFilePart): Promise<JsonMap> },
) {
  return callHosted(BASE, false, spec, name, args, AbortSignal.timeout(5000), fetchImpl, auth, files ? { files } : {});
}

test("query parameters follow OpenAPI style and explode with wire names", () => {
  const search = tool({
    inputSchema: props("tags", "ids", "words", "pipes", "filter", "status", "raw", "plain"),
    params: [
      { arg: "tags", name: "tag", in: "query" },
      { arg: "ids", name: "id", in: "query", style: "form", explode: false },
      { arg: "words", name: "q", in: "query", style: "spaceDelimited" },
      { arg: "pipes", name: "p", in: "query", style: "pipeDelimited" },
      { arg: "filter", name: "filter", in: "query", style: "deepObject" },
      { arg: "status", name: "filter[status]", in: "query" },
      { arg: "raw", name: "raw", in: "query", style: "json" },
    ],
  });
  const built = buildHostedRequest(BASE, search, {
    tags: ["a", "b"],
    ids: [1, 2],
    words: ["x", "y"],
    pipes: ["m", "n"],
    filter: { owner: "me", range: { from: 1 } },
    status: "open",
    raw: { k: 1 },
    plain: "yes",
  });
  assert.ok(!("error" in built));
  const url = new URL(built.url);
  assert.deepEqual(url.searchParams.getAll("tag"), ["a", "b"]);
  assert.equal(url.searchParams.get("id"), "1,2");
  assert.equal(url.searchParams.get("q"), "x y");
  assert.equal(url.searchParams.get("p"), "m|n");
  assert.equal(url.searchParams.get("filter[owner]"), "me");
  assert.equal(url.searchParams.get("filter[range][from]"), "1");
  assert.equal(url.searchParams.get("filter[status]"), "open");
  assert.equal(url.searchParams.get("raw"), '{"k":1}');
  assert.equal(url.searchParams.get("plain"), "yes");
});

test("header and cookie parameters are sent, unsafe values are refused, and auth wins", async () => {
  const op = tool({
    inputSchema: props("trace", "session", "auth"),
    params: [
      { arg: "trace", name: "X-Trace", in: "header" },
      { arg: "session", name: "sid", in: "cookie" },
      { arg: "auth", name: "Authorization", in: "header" },
    ],
    headers: { "X-Api-Version": "2" },
    response: { accept: "application/vnd.api+json" },
  });
  const { calls, fetchImpl } = recorder();
  const auth = { headers: { Authorization: "Bearer real-token" }, query: {} };
  await call(
    { tools: [op], headers: { "Notion-Version": "2022" } },
    "op",
    { trace: "t-1", session: "a b", auth: "Bearer forged" },
    fetchImpl,
    auth,
  );
  assert.equal(calls[0]!.headers["X-Trace"], "t-1");
  assert.equal(calls[0]!.headers.Cookie, "sid=a%20b");
  assert.equal(calls[0]!.headers.Authorization, "Bearer real-token");
  assert.equal(calls[0]!.headers["X-Api-Version"], "2");
  assert.equal(calls[0]!.headers["Notion-Version"], "2022");
  assert.equal(calls[0]!.headers.Accept, "application/vnd.api+json");
  const injected = await call({ tools: [op] }, "op", { trace: "x\r\nX-Evil: 1" }, fetchImpl);
  assert.deepEqual(injected, { text: "VALIDATION", isError: true });
  assert.equal(calls.length, 1);
});

test("JSON bodies support root, renamed fields, into, and fixed members", () => {
  const rpc = tool({
    method: "POST",
    action: "write",
    path: "/rpc",
    inputSchema: props("userId", "limit"),
    body: { encoding: "json", into: "params", fixed: { jsonrpc: "2.0", method: "users.list" }, fields: { userId: "user_id" } },
  });
  assert.deepEqual(buildHostedRequest(BASE, rpc, { userId: 7, limit: 2 }), {
    url: `${BASE}/rpc`,
    method: "POST",
    body: '{"params":{"user_id":7,"limit":2},"jsonrpc":"2.0","method":"users.list"}',
  });
  assert.deepEqual(buildHostedRequest(BASE, rpc, {}), { url: `${BASE}/rpc`, method: "POST", body: '{"jsonrpc":"2.0","method":"users.list"}' });
  const bulk = tool({ method: "POST", action: "write", inputSchema: props("items"), body: { encoding: "json", root: "items" } });
  assert.deepEqual(buildHostedRequest(BASE, bulk, { items: [1, 2] }), { url: `${BASE}/items`, method: "POST", body: "[1,2]" });
});

test("form, xml, and text bodies are encoded with their media types", async () => {
  const { calls, fetchImpl } = recorder();
  const form = tool({ name: "form", method: "POST", action: "write", inputSchema: props("name", "tags", "meta"), body: { encoding: "form" } });
  const xml = tool({ name: "xml", method: "PUT", action: "write", inputSchema: props("name"), body: { encoding: "xml", into: "pet" } });
  const text = tool({ name: "text", method: "POST", action: "write", inputSchema: props("note"), body: { encoding: "text", root: "note" } });
  const spec = { tools: [form, xml, text] };
  await call(spec, "form", { name: "A&B", tags: ["x", "y"], meta: { color: "red" } }, fetchImpl);
  await call(spec, "xml", { name: "<Rex>" }, fetchImpl);
  await call(spec, "text", { note: "hello" }, fetchImpl);
  assert.equal(calls[0]!.headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.equal(calls[0]!.body, "name=A%26B&tags=x&tags=y&meta%5Bcolor%5D=red");
  assert.equal(calls[0]!.headers["Content-Length"], String(calls[0]!.body!.length));
  assert.equal(calls[1]!.headers["Content-Type"], "application/xml");
  assert.equal(calls[1]!.body, '<?xml version="1.0" encoding="UTF-8"?><pet><name>&#60;Rex&#62;</name></pet>');
  assert.equal(calls[2]!.headers["Content-Type"], "text/plain; charset=utf-8");
  assert.equal(calls[2]!.body, "hello");
});

test("multipart bodies carry base64 files and hub files without header injection", async () => {
  const upload = tool({
    method: "POST",
    action: "write",
    path: "/upload",
    inputSchema: props("title", "file"),
    body: { encoding: "multipart", files: ["file"], fields: { file: "attachment" } },
  });
  const { calls, fetchImpl } = recorder();
  const data = Buffer.from([0, 1, 2, 255]).toString("base64");
  const outcome = await call(
    { tools: [upload] },
    "op",
    { title: "Q1", file: { name: 'a"\r\nb.bin', contentType: "application/pdf", data } },
    fetchImpl,
  );
  assert.equal(outcome.isError, false);
  const sent = calls.at(-1)!;
  const boundary = /boundary=(\S+)/.exec(sent.headers["Content-Type"]!)![1]!;
  assert.match(sent.headers["Content-Type"]!, /^multipart\/form-data; boundary=/);
  const body = Buffer.from(sent.bytes!);
  assert.equal(sent.headers["Content-Length"], String(body.byteLength));
  const textual = body.toString("latin1");
  assert.ok(textual.includes(`--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\nQ1\r\n`));
  assert.ok(textual.includes('name="attachment"; filename="a___b.bin"\r\nContent-Type: application/pdf\r\n\r\n'));
  assert.ok(body.includes(Buffer.from([0, 1, 2, 255])));
  assert.ok(textual.endsWith(`--${boundary}--\r\n`));

  const stored: HostedFilePart = { filename: "report.pdf", contentType: "application/pdf", data: Buffer.from("PDF") };
  const files = { read: async (id: string) => (id === "file-1" ? stored : null), store: async () => ({}) };
  const viaHub = await call({ tools: [upload] }, "op", { file: { file_id: "file-1" } }, fetchImpl, NO_AUTH, files);
  assert.equal(viaHub.isError, false);
  assert.ok(
    Buffer.from(calls.at(-1)!.bytes!).toString("latin1").includes('filename="report.pdf"\r\nContent-Type: application/pdf\r\n\r\nPDF\r\n'),
  );
  assert.deepEqual(await call({ tools: [upload] }, "op", { file: { file_id: "missing" } }, fetchImpl, NO_AUTH, files), {
    text: "File not found.",
    isError: true,
  });
  const noStore = await call({ tools: [upload] }, "op", { file: { file_id: "file-1" } }, fetchImpl);
  assert.equal(noStore.isError, true);
  assert.match(noStore.text, /base64/);
});

test("binary bodies send the decoded root argument", async () => {
  const put = tool({
    method: "PUT",
    action: "write",
    path: "/blob",
    inputSchema: props("content"),
    body: { encoding: "binary", root: "content", contentType: "image/png" },
  });
  const { calls, fetchImpl } = recorder();
  await call({ tools: [put] }, "op", { content: Buffer.from("png-bytes").toString("base64") }, fetchImpl);
  assert.equal(calls[0]!.headers["Content-Type"], "image/png");
  assert.equal(Buffer.from(calls[0]!.bytes!).toString("utf8"), "png-bytes");
  assert.equal(calls[0]!.body, undefined);
});

test("renderHostedRequest previews the request without secrets", () => {
  const op = tool({
    method: "POST",
    action: "write",
    inputSchema: props("name", "trace"),
    params: [{ arg: "trace", name: "X-Trace", in: "header" }],
  });
  const bearer = renderHostedRequest(BASE, {}, op, { name: "Ada", trace: "t" }, { authType: "bearer", authHeader: "" });
  assert.deepEqual(bearer, {
    method: "POST",
    url: `${BASE}/items`,
    headers: { Accept: "application/json", "X-Trace": "t", "Content-Type": "application/json", Authorization: "Bearer <auth>" },
    body: '{"name":"Ada"}',
  });
  const keyed = renderHostedRequest(BASE, {}, tool({ inputSchema: props("q") }), { q: "x" }, { authType: "query", authHeader: "api_key" });
  assert.ok(!("error" in keyed) && keyed.url === `${BASE}/items?q=x&api_key=<auth>`);
  const session = renderHostedRequest(BASE, { session: proxmox }, tool({}), {});
  assert.ok(!("error" in session));
  assert.equal(session.headers.Cookie, "PVEAuthCookie=<session:ticket>");
  assert.equal(session.headers.CSRFPreventionToken, "<session:csrf>");
  const upload = tool({ method: "POST", action: "write", inputSchema: props("file"), body: { encoding: "multipart", files: ["file"] } });
  const preview = renderHostedRequest(BASE, {}, upload, { file: { file_id: "abc" } });
  assert.ok(!("error" in preview) && preview.body.includes("<hub file abc>"));
  assert.deepEqual(renderHostedRequest(BASE, {}, tool({ path: "/x/{id}", inputSchema: props("id") }), {}), { error: "VALIDATION" });
});

test("JSON answers become structured content, honor projection, and cut long lists", async () => {
  const list = tool({
    inputSchema: props("cursor"),
    response: {
      kind: "json",
      items: "/data",
      outputSchema: {
        type: "object",
        properties: { data: { type: "array", items: { type: "object", required: ["id"], properties: { id: { type: "integer" } } } } },
        required: ["data"],
      },
      pagination: { kind: "cursor", param: "cursor", next: "/next" },
      headers: ["X-Total-Count"],
    },
  });
  const many = Array.from({ length: 400 }, (_, index) => ({
    id: index,
    name: `item ${index}`,
    note: "x".repeat(60),
    owner: { login: `u${index}`, id: index },
  }));
  const { fetchImpl } = recorder(() => json({ data: many, next: "c-2" }, { "x-total-count": "400" }));
  const full = await call({ tools: [list] }, "op", {}, fetchImpl);
  assert.equal(full.isError, false);
  assert.match(full.text, /\[showing \d+ of 400 items/);
  assert.match(full.text, /More results: call op again with the same arguments and \{"cursor":"c-2"\}/);
  assert.match(full.text, /Response headers: X-Total-Count: 400/);
  assert.ok(Array.isArray(full.structured!.data));
  const projected = await call({ tools: [list] }, "op", { fields: ["id", "owner.login"] }, fetchImpl);
  assert.deepEqual((projected.structured!.data as JsonMap[])[3], { id: 3, owner: { login: "u3" } });
  assert.doesNotMatch(projected.text, /showing/);

  const array = tool({ name: "arr", response: { kind: "json", outputSchema: { type: "array", items: { type: "object" } } } });
  const answered = await call({ tools: [array] }, "arr", {}, recorder(() => json([{ a: 1 }])).fetchImpl);
  assert.deepEqual(answered.structured, { items: [{ a: 1 }] });
  const plain = await call(
    { tools: [array] },
    "arr",
    {},
    recorder(() => new Response("not json", { headers: { "content-type": "text/plain" } })).fetchImpl,
  );
  assert.deepEqual(plain.structured, {});
  const object = tool({ name: "obj", response: { kind: "json" } });
  const single = await call(
    { tools: [object] },
    "obj",
    {},
    recorder(() => json({ id: 1 }, { location: "https://api.example.com/v1/items/1" }, 201)).fetchImpl,
  );
  assert.deepEqual(single.structured, { id: 1 });
  assert.match(single.text, /Response headers: Location: https:\/\/api\.example\.com\/v1\/items\/1/);
});

test("pagination hints read Link headers, pages, and offsets", async () => {
  const linked = tool({
    inputSchema: props("page"),
    params: [{ arg: "page", name: "page[number]", in: "query" }],
    response: { kind: "json", pagination: { kind: "link" } },
  });
  const link =
    '<https://api.example.com/v1/items?page%5Bnumber%5D=3>; rel="next", <https://api.example.com/v1/items?page%5Bnumber%5D=9>; rel="last"';
  const byLink = await call({ tools: [linked] }, "op", { page: 2 }, recorder(() => json([{ id: 1 }], { link })).fetchImpl);
  assert.match(byLink.text, /\{"page":"3"\}/);
  const paged = tool({ inputSchema: props("page"), response: { kind: "json", items: "/rows", pagination: { kind: "page", param: "page" } } });
  assert.match((await call({ tools: [paged] }, "op", { page: 4 }, recorder(() => json({ rows: [1] })).fetchImpl)).text, /\{"page":5\}/);
  assert.doesNotMatch((await call({ tools: [paged] }, "op", { page: 4 }, recorder(() => json({ rows: [] })).fetchImpl)).text, /More results/);
  const offset = tool({ inputSchema: props("offset"), response: { kind: "json", pagination: { kind: "offset", param: "offset" } } });
  assert.match((await call({ tools: [offset] }, "op", { offset: 10 }, recorder(() => json([1, 2, 3])).fetchImpl)).text, /\{"offset":13\}/);
});

test("binary answers are stored as media files or described by size and type", async () => {
  const download = tool({ response: { kind: "binary" } });
  const pdf = () =>
    new Response(Buffer.from("%PDF-1.7 data"), {
      headers: { "content-type": "application/pdf", "content-disposition": 'attachment; filename="report 1.pdf"' },
    });
  const described = await call({ tools: [download] }, "op", {}, recorder(pdf).fetchImpl);
  assert.equal(described.isError, false);
  assert.match(described.text, /application\/pdf, 13 bytes/);
  const kept: HostedFilePart[] = [];
  const files = {
    read: async () => null,
    store: async (file: HostedFilePart) => {
      kept.push(file);
      return { url: "https://hub.example.com/api/media/f1?sig=1", file_id: "f1", content_type: file.contentType };
    },
  };
  const stored = await call({ tools: [download] }, "op", {}, recorder(pdf).fetchImpl, NO_AUTH, files);
  assert.equal(kept[0]!.filename, "report_1.pdf");
  assert.equal(kept[0]!.contentType, "application/pdf");
  assert.match(stored.text, /"file_id":"f1"/);
  const png = () => new Response("png", { headers: { "content-type": "image/png" } });
  await call({ tools: [download] }, "op", {}, recorder(png).fetchImpl, NO_AUTH, files);
  assert.equal(kept[1]!.contentType, "image/png");
  const html = () => new Response("<html>", { headers: { "content-type": "text/html" } });
  await call({ tools: [download] }, "op", {}, recorder(html).fetchImpl, NO_AUTH, files);
  assert.equal(kept[2]!.contentType, "application/octet-stream");
  const legacy = await call({ tools: [tool({})] }, "op", {}, recorder(pdf).fetchImpl);
  assert.match(legacy.text, /application\/pdf, 13 bytes/);
});

const proxmox: HostedSessionLogin = {
  method: "POST",
  path: "/access/ticket",
  encoding: "form",
  fields: { username: "{username}", password: "{password}" },
  tokens: { ticket: { from: "body", name: "/data/ticket" }, csrf: { from: "body", name: "/data/CSRFPreventionToken" } },
  apply: [
    { in: "cookie", name: "PVEAuthCookie", source: "ticket" },
    { in: "header", name: "CSRFPreventionToken", source: "csrf" },
  ],
};

test("session login fetches a ticket once, applies it, re-logs in on 401, and hides it", async () => {
  forgetAllHostedSessions();
  const nodes = tool({ name: "nodes", path: "/nodes", response: { kind: "json" } });
  const spec = { tools: [nodes], session: proxmox };
  const password = "pass" + "word-123";
  const login = { username: "root@pam", password, key: "key-1" };
  const auth: McpHostedAuth = { headers: {}, query: {}, login };
  let ticket = 0;
  let expire = false;
  const { calls, fetchImpl } = recorder((sent) => {
    if (sent.url.endsWith("/access/ticket")) {
      ticket += 1;
      return json({ data: { ticket: `PVE:root@pam:TICKET${ticket}`, CSRFPreventionToken: `CSRF${ticket}` } });
    }
    if (expire) {
      expire = false;
      return new Response("", { status: 401 });
    }
    return json({ data: [{ node: "pve", echo: sent.headers.Cookie }] });
  });
  const first = await call(spec, "nodes", {}, fetchImpl, auth);
  assert.equal(first.isError, false);
  assert.equal(calls[0]!.url, `${BASE}/access/ticket`);
  assert.equal(calls[0]!.method, "POST");
  assert.equal(calls[0]!.body, `username=root%40pam&password=${password}`);
  assert.equal(calls[1]!.headers.Cookie, "PVEAuthCookie=PVE:root@pam:TICKET1");
  assert.equal(calls[1]!.headers.CSRFPreventionToken, "CSRF1");
  assert.doesNotMatch(first.text, /TICKET1/);
  assert.match(first.text, /\[redacted\]/);
  await call(spec, "nodes", {}, fetchImpl, auth);
  assert.equal(calls.filter((sent) => sent.url.endsWith("/access/ticket")).length, 1);
  expire = true;
  const renewed = await call(spec, "nodes", {}, fetchImpl, auth);
  assert.equal(renewed.isError, false);
  assert.equal(calls.filter((sent) => sent.url.endsWith("/access/ticket")).length, 2);
  assert.equal(calls.at(-1)!.headers.Cookie, "PVEAuthCookie=PVE:root@pam:TICKET2");

  forgetAllHostedSessions();
  const refused = recorder((sent) => (sent.url.endsWith("/access/ticket") ? new Response("", { status: 401 }) : json({})));
  assert.deepEqual(await call(spec, "nodes", {}, refused.fetchImpl, auth), { text: "MCP_AUTH_FAILED", isError: true });
  assert.equal(refused.calls.length, 1);
  const crossSite = { ...proxmox, path: "//evil.example.com/login" };
  assert.equal(hostedSessionSchema.safeParse(crossSite).success, false);
});

test("hostedAuth turns basic credentials into a session login only when the spec has one", async () => {
  const { seal } = await import("@/lib/crypto");
  const { hostedAuth } = await import("@/lib/mcp/auth");
  const secret = seal("pass" + "word-123");
  const server = { id: "s1", url: BASE, authType: "basic" as const, authHeader: "root@pam", authSecret: secret };
  const withSession = hostedAuth({ ...server, spec: { session: proxmox } });
  assert.deepEqual(withSession.headers, {});
  assert.equal(withSession.login?.username, "root@pam");
  assert.equal(withSession.login!.key.includes("pass" + "word-123"), false);
  assert.notEqual(hostedAuth({ ...server, authSecret: seal("other-secret"), spec: { session: proxmox } }).login!.key, withSession.login!.key);
  assert.notEqual(hostedAuth({ ...server, credentialId: "c1", spec: { session: proxmox } }).login!.key, withSession.login!.key);
  assert.match(hostedAuth(server).headers.Authorization!, /^Basic /);
  assert.equal(hostedAuth(server).login, undefined);
});

test("toolSpecOf adds a projection argument and a lenient output schema only for JSON tools", () => {
  const legacy = tool({});
  assert.deepEqual(toolSpecOf(legacy), {
    name: "op",
    title: "",
    description: "",
    inputSchema: { type: "object", properties: {} },
    action: "read",
  });
  const typed = tool({
    response: {
      kind: "json",
      outputSchema: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "integer" }, required: { type: "boolean" }, tags: { type: "array", minItems: 1, items: { enum: ["a"] } } },
      },
    },
  });
  const spec = toolSpecOf(typed);
  assert.equal(projectionArg(typed), "fields");
  assert.equal(((spec.inputSchema.properties as JsonMap).fields as JsonMap).type, "array");
  assert.deepEqual(spec.outputSchema, {
    type: "object",
    properties: {
      id: { type: ["integer", "null"] },
      required: { type: ["boolean", "null"] },
      tags: { type: ["array", "null"], items: { enum: ["a", null] } },
    },
  });
  const clash = tool({ inputSchema: props("fields"), response: { kind: "json" } });
  assert.equal(projectionArg(clash), "response_fields");
  assert.equal(projectionArg(tool({ response: { kind: "text" } })), null);
  assert.deepEqual(mcpOutputSchema({ type: "array", items: { type: "string" } }), {
    type: "object",
    properties: { items: { type: ["array", "null"], items: { type: ["string", "null"] } } },
  });
  assert.deepEqual(hostedStructured("x"), { value: "x" });
  const sent = buildHostedRequest(
    BASE,
    { ...clash, inputSchema: { ...props("fields"), additionalProperties: true } },
    { fields: "a", response_fields: ["id"] },
  );
  assert.ok(!("error" in sent) && sent.url === `${BASE}/items?fields=a`);
});

test("tool and spec schemas check wiring, headers, and sessions", () => {
  const valid = (change: Partial<HostedTool>) => hostedToolSchema.safeParse(tool(change)).success;
  assert.equal(valid({ inputSchema: props("a"), params: [{ arg: "a", name: "a", in: "query" }] }), true);
  assert.equal(valid({ inputSchema: props("a"), params: [{ arg: "b", name: "b", in: "query" }] }), false);
  assert.equal(
    valid({
      inputSchema: props("a", "b"),
      params: [
        { arg: "a", name: "x", in: "query" },
        { arg: "b", name: "x", in: "query" },
      ],
    }),
    false,
  );
  assert.equal(valid({ inputSchema: props("a"), params: [{ arg: "a", name: "Authorization", in: "header" }] }), false);
  assert.equal(valid({ inputSchema: props("a"), params: [{ arg: "a", name: "a", in: "header", style: "deepObject" }] }), false);
  assert.equal(valid({ inputSchema: props("a"), params: [{ arg: "a", name: "a", in: "path" }] }), false);
  assert.equal(valid({ method: "POST", inputSchema: props("f"), body: { encoding: "json", files: ["f"] } }), false);
  assert.equal(valid({ method: "POST", inputSchema: props("f"), body: { encoding: "multipart", files: ["f"] } }), true);
  assert.equal(valid({ method: "POST", inputSchema: props("f"), body: { encoding: "binary" } }), false);
  assert.equal(valid({ method: "POST", inputSchema: props("f"), body: { encoding: "json", root: "g" } }), false);
  assert.equal(valid({ headers: { "X-Version": "1" } }), true);
  assert.equal(valid({ headers: { Authorization: "Bearer x" } }), false);
  assert.equal(valid({ headers: { "X-Version": "1\r\nX-Evil: 2" } }), false);
  assert.equal(hostedSessionSchema.safeParse(proxmox).success, true);
  assert.equal(hostedSessionSchema.safeParse({ ...proxmox, apply: [{ in: "header", name: "X", source: "missing" }] }).success, false);
  assert.equal(
    hostedSessionSchema.safeParse({
      ...proxmox,
      tokens: { ticket: { from: "body", name: "data.ticket" } },
      apply: [{ in: "cookie", name: "C", source: "ticket" }],
    }).success,
    false,
  );
  const server = {
    name: "PVE",
    description: "",
    baseUrl: "https://pve.example.com:8006/api2/json",
    internal: false,
    tools: [tool({})],
    secret: "s",
    session: proxmox,
  };
  assert.equal(hostedServerSchema.safeParse({ ...server, authType: "basic", authHeader: "root@pam" }).success, true);
  assert.equal(hostedServerSchema.safeParse({ ...server, authType: "bearer", authHeader: "" }).success, false);
  const read = hostedSpec({ tools: [tool({})], headers: { "Notion-Version": "2022" }, session: proxmox });
  assert.deepEqual(read.headers, { "Notion-Version": "2022" });
  assert.deepEqual(read.session, proxmox);
  assert.deepEqual(hostedSpec({ tools: [tool({})], headers: { Host: "x" } }), { tools: [tool({})] });
});

test("OData key paths keep their quotes and parentheses and escape quotes in values", () => {
  const keyed = tool({ path: "/Drivers('{Code}')", inputSchema: { ...props("Code"), required: ["Code"] } });
  assert.equal(hostedToolSchema.safeParse(keyed).success, true);
  const built = buildHostedRequest(BASE, keyed, { Code: "O'Neil" });
  assert.ok(!("error" in built));
  assert.equal(new URL(built.url).pathname, "/v1/Drivers('O%27%27Neil')");
  const call = tool({ path: "/NearestVehicles(Lat={Lat},Lon={Lon})", inputSchema: props("Lat", "Lon") });
  const nearest = buildHostedRequest(BASE, call, { Lat: 1.5, Lon: 2 });
  assert.ok(!("error" in nearest));
  assert.equal(new URL(nearest.url).pathname, "/v1/NearestVehicles(Lat=1.5,Lon=2)");
});
