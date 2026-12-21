import assert from "node:assert/strict";
import { test } from "bun:test";
import { SyncError, createSyncHttp, retryAfterMs } from "@/lib/rag/sync/http";
import { globMatches, pathSelected, syncableName } from "@/lib/rag/sync/files";
import { parseXml, xmlText } from "@/lib/rag/sync/xml";
import type { SyncTransport } from "@/types/knowledge-sync";

type Call = { url: string; method: string; headers: Record<string, string> };

function transportOf(handler: (call: Call) => Response): { transport: SyncTransport; calls: Call[] } {
  const calls: Call[] = [];
  const transport: SyncTransport = async (url, init) => {
    const call = { url, method: init.method, headers: init.headers };
    calls.push(call);
    return handler(call);
  };
  return { transport, calls };
}

function codeOf(err: unknown): string {
  return err instanceof SyncError ? err.code : String(err);
}

test("private and metadata addresses are refused before any request unless the connection is internal", async () => {
  const { transport, calls } = transportOf(() => new Response("ok"));
  const http = createSyncHttp({ transport, internal: false, signal: new AbortController().signal });
  for (const url of [
    "http://127.0.0.1:9000/x",
    "https://10.0.0.5/x",
    "https://169.254.169.254/latest",
    "https://localhost/x",
    "http://example.com/x",
  ]) {
    await assert.rejects(http.request(url), (err) => codeOf(err) === "CONNECTION_URL_BLOCKED", url);
  }
  assert.equal(calls.length, 0);
  const internal = createSyncHttp({ transport, internal: true, signal: new AbortController().signal });
  assert.equal((await internal.request("http://127.0.0.1:9000/x")).text(), "ok");
  await assert.rejects(internal.request("http://169.254.169.254/latest"), (err) => codeOf(err) === "CONNECTION_URL_BLOCKED");
});

test("redirects are re-checked and drop credentials when they leave the origin", async () => {
  const { transport, calls } = transportOf((call) => {
    if (call.url === "https://api.example.com/start")
      return new Response(null, { status: 302, headers: { location: "https://cdn.example.net/file" } });
    if (call.url === "https://api.example.com/inside")
      return new Response(null, { status: 302, headers: { location: "http://192.168.1.10/file" } });
    return new Response("payload");
  });
  const http = createSyncHttp({ transport, internal: false, signal: new AbortController().signal });
  const response = await http.request("https://api.example.com/start", { headers: { authorization: "Bearer secret", accept: "*/*" } });
  assert.equal(response.text(), "payload");
  assert.equal(calls[1]!.url, "https://cdn.example.net/file");
  assert.deepEqual(calls[1]!.headers, { accept: "*/*" });
  await assert.rejects(http.request("https://api.example.com/inside"), (err) => codeOf(err) === "CONNECTION_URL_BLOCKED");
});

test("429 and 5xx answers back off by Retry-After and then fail with a mapped code", async () => {
  let attempts = 0;
  const { transport } = transportOf(() => {
    attempts += 1;
    return attempts < 3 ? new Response("slow", { status: 429, headers: { "retry-after": "2" } }) : new Response("done");
  });
  const waits: number[] = [];
  const http = createSyncHttp({ transport, internal: false, signal: new AbortController().signal, wait: async (ms) => void waits.push(ms) });
  assert.equal((await http.request("https://api.example.com/x")).text(), "done");
  assert.deepEqual(waits, [2000, 2000]);

  const always = transportOf(() => new Response("no", { status: 503 }));
  const failing = createSyncHttp({
    transport: always.transport,
    internal: false,
    signal: new AbortController().signal,
    wait: async () => undefined,
  });
  await assert.rejects(failing.request("https://api.example.com/x"), (err) => codeOf(err) === "CONNECTION_UNREACHABLE");
  assert.equal(always.calls.length, 4);
  assert.equal(retryAfterMs("Wed, 01 Dec 2026 10:00:10 GMT", Date.parse("2026-12-01T10:00:00Z")), 10_000);
});

test("status codes map to sync errors and responses are size capped", async () => {
  const { transport } = transportOf((call) => {
    if (call.url.endsWith("/auth")) return new Response("", { status: 401 });
    if (call.url.endsWith("/missing")) return new Response("", { status: 404 });
    return new Response("x".repeat(2048));
  });
  const http = createSyncHttp({ transport, internal: false, signal: new AbortController().signal });
  await assert.rejects(
    http.request("https://api.example.com/auth"),
    (err) => err instanceof SyncError && err.code === "CONNECTION_REJECTED" && err.status === 401,
  );
  await assert.rejects(http.request("https://api.example.com/missing"), (err) => codeOf(err) === "SYNC_NOT_FOUND");
  await assert.rejects(http.request("https://api.example.com/big", { maxBytes: 1024 }), (err) => codeOf(err) === "SYNC_TOO_LARGE");
});

test("request budgets stop a run instead of sending more requests", async () => {
  const { transport, calls } = transportOf(() => new Response("ok"));
  const http = createSyncHttp({
    transport,
    internal: false,
    signal: new AbortController().signal,
    budget: { requests: 2, bytes: 1024, deadline: Date.now() + 60_000 },
  });
  await http.request("https://api.example.com/1");
  await http.request("https://api.example.com/2");
  await assert.rejects(http.request("https://api.example.com/3"), (err) => codeOf(err) === "SYNC_BUDGET_EXCEEDED");
  assert.equal(calls.length, 2);
});

test("globs match by name anywhere or by path from the source root without backtracking blowups", () => {
  assert.ok(globMatches("*.md", "docs/guide/intro.md"));
  assert.ok(globMatches("docs/**", "docs/guide/intro.md"));
  assert.ok(!globMatches("docs/*", "docs/guide/intro.md"));
  assert.ok(globMatches("docs/*/intro.md", "docs/guide/intro.md"));
  assert.ok(globMatches("**/drafts/**", "a/b/drafts/c.md"));
  assert.ok(globMatches("INTRO.MD", "intro.md"));
  assert.ok(!pathSelected("drafts/a.md", [], ["drafts/**"]));
  assert.ok(pathSelected("docs/a.md", ["docs/**"], ["drafts/**"]));
  assert.ok(!pathSelected("src/a.md", ["docs/**"], []));
  const started = Date.now();
  assert.ok(!globMatches(`${"*a".repeat(40)}b`, "a".repeat(190)));
  assert.ok(Date.now() - started < 500);
  assert.ok(syncableName("Report.PDF"));
  assert.ok(syncableName("notes.md"));
  assert.ok(!syncableName("archive.zip"));
  assert.ok(!syncableName("binary"));
});

test("the XML reader parses namespaced documents and refuses DTDs and entity declarations", () => {
  const root = parseXml(
    '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/a%20b.md</d:href><![CDATA[x]]><!-- c --></d:response></d:multistatus>',
  );
  assert.equal(xmlText(root, "multistatus", "response", "href"), "/a%20b.md");
  assert.throws(
    () => parseXml('<!DOCTYPE x [<!ENTITY a "aaaa">]><x>&a;</x>'),
    (err) => codeOf(err) === "CONNECTION_RESPONSE_INVALID",
  );
  assert.throws(
    () => parseXml("<a><b></a>"),
    (err) => codeOf(err) === "CONNECTION_RESPONSE_INVALID",
  );
  assert.equal(xmlText(parseXml("<a>&lt;b&gt; &amp; &#228;</a>"), "a"), "<b> & ä");
});
