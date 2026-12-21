import assert from "node:assert/strict";
import { test } from "bun:test";
import { parseCursor, runConnector, type SyncFilters } from "@/lib/rag/sync/engine";
import { SyncError } from "@/lib/rag/sync/http";
import type { JsonValue } from "@/lib/db/types";
import type { KnowledgeSourceRow, SourceDocumentInput, SourceRunContext } from "@/types/knowledge";
import type { ConnectorContext, JsonState, SyncConnector, SyncItem, SyncPage } from "@/types/knowledge-sync";
import type { VectorStoreRow } from "@/types/rag";

type Known = Map<string, { fileId: string; remoteVersion: string; contentHash: string }>;

const FILTERS: SyncFilters = { include: [], exclude: [], fileBytes: 1024 };

function item(id: string, version: string, extra: Partial<SyncItem> = {}): SyncItem {
  return { externalId: id, path: id, name: id.split("/").pop()!, version, size: 10, contentType: "text/markdown", title: id, ref: {}, ...extra };
}

function connectorOf(
  pages: SyncPage[],
  options: {
    delta?: boolean;
    fail?: Set<string>;
    failCode?: SyncError;
    listError?: (state: JsonState, delta: string | null) => Error | null;
  } = {},
) {
  const fetched: string[] = [];
  const listed: { state: JsonState; delta: string | null }[] = [];
  const connector: SyncConnector = {
    provider: "s3",
    delta: options.delta ?? false,
    minIntervalMs: 0,
    test: async () => ({ account: "", detail: "" }),
    browse: async () => [],
    listPage: async (_ctx, _source, state, delta) => {
      listed.push({ state, delta });
      const error = options.listError?.(state, delta);
      if (error) throw error;
      const index = typeof state === "number" ? state : 0;
      return pages[index]!;
    },
    fetch: async (_ctx, _source, entry) => {
      fetched.push(entry.externalId);
      if (options.fail?.has(entry.externalId)) throw options.failCode ?? new SyncError("SYNC_NOT_FOUND", 404);
      return {
        payload: new TextEncoder().encode(`body of ${entry.externalId}`),
        filename: entry.name,
        contentType: entry.contentType,
        title: entry.title,
      };
    },
  };
  return { connector, fetched, listed };
}

function runOf(input: {
  known?: Known;
  cursor?: unknown;
  heartbeat?: () => boolean;
  upsert?: (doc: SourceDocumentInput) => "added" | "updated" | "unchanged";
}) {
  const upserted: SourceDocumentInput[] = [];
  const removed: string[][] = [];
  const cursors: JsonValue[] = [];
  const known: Known = input.known ?? new Map();
  const run: SourceRunContext = {
    source: { id: "src", cursor: (input.cursor ?? {}) as JsonValue, autoRemove: true } as KnowledgeSourceRow,
    store: { id: "store", orgId: "org" } as VectorStoreRow,
    signal: new AbortController().signal,
    heartbeat: async () => input.heartbeat?.() ?? true,
    upsert: async (doc) => {
      upserted.push(doc);
      return input.upsert?.(doc) ?? (known.has(doc.externalId) ? "updated" : "added");
    },
    known: async () => new Map(known),
    remove: async (ids) => {
      removed.push(ids);
      return ids.length;
    },
    saveCursor: async (cursor) => void cursors.push(cursor),
  };
  return { run, upserted, removed, cursors };
}

const ctx = {} as ConnectorContext;

function run(connector: SyncConnector, harness: ReturnType<typeof runOf>, overrides: Partial<Parameters<typeof runConnector>[0]> = {}) {
  return runConnector({
    connector,
    connection: ctx,
    run: harness.run,
    source: {},
    filters: FILTERS,
    autoRemove: true,
    deadline: Date.now() + 60_000,
    ...overrides,
  });
}

const knownOf = (entries: [string, string][]): Known =>
  new Map(entries.map(([id, version]) => [id, { fileId: `file-${id}`, remoteVersion: version, contentHash: "h" }]));

test("a full listing adds new files, updates changed ones, skips unchanged ones without downloading, and removes vanished ones", async () => {
  const { connector, fetched } = connectorOf([
    { items: [item("a.md", "v1"), item("b.md", "v2")], next: 1 },
    { items: [item("c.md", "v1")], next: null },
  ]);
  const harness = runOf({
    known: knownOf([
      ["a.md", "v1"],
      ["b.md", "v1"],
      ["gone.md", "v1"],
    ]),
  });
  const result = await run(connector, harness);
  assert.deepEqual(fetched, ["b.md", "c.md"]);
  assert.deepEqual(
    harness.upserted.map((doc) => [doc.externalId, doc.remoteVersion]),
    [
      ["b.md", "v2"],
      ["c.md", "v1"],
    ],
  );
  assert.deepEqual(harness.removed, [["gone.md"]]);
  assert.equal(result.more, false);
  assert.deepEqual({ ...result.stats }, { discovered: 3, added: 1, updated: 1, unchanged: 1, removed: 1, skipped: 0, failed: 0 });
  assert.deepEqual(parseCursor(result.cursor), { mode: "full", list: null, seen: [], delta: null });
});

test("unsupported types, excluded paths, and oversized files are skipped and per-file failures do not stop the run", async () => {
  const { connector, fetched } = connectorOf(
    [
      {
        items: [item("a.zip", "1"), item("drafts/x.md", "1"), item("big.pdf", "1", { size: 5000 }), item("broken.md", "1"), item("ok.md", "1")],
        next: null,
      },
    ],
    { fail: new Set(["broken.md"]) },
  );
  const harness = runOf({});
  const result = await run(connector, harness, { filters: { include: [], exclude: ["drafts/**"], fileBytes: 1024 } });
  assert.deepEqual(fetched, ["broken.md", "ok.md"]);
  assert.equal(result.stats.skipped, 3);
  assert.equal(result.stats.failed, 1);
  assert.equal(result.stats.added, 1);
});

test("a listing cut short by the deadline checkpoints, removes nothing, and resumes where it stopped", async () => {
  const pages: SyncPage[] = [
    { items: [item("a.md", "v1")], next: 1 },
    { items: [item("b.md", "v1")], next: null },
  ];
  let clock = 0;
  const first = connectorOf(pages);
  const harness = runOf({ known: knownOf([["old.md", "v1"]]) });
  const partial = await run(first.connector, harness, {
    deadline: 10,
    now: () => clock,
    run: {
      ...harness.run,
      upsert: async (doc) => {
        clock = 20;
        harness.upserted.push(doc);
        return "added";
      },
    },
  });
  assert.equal(partial.more, true);
  assert.deepEqual(harness.removed, []);
  const saved = parseCursor(partial.cursor);
  assert.equal(saved.list, 1);
  assert.equal(saved.seen.length, 1);

  const second = connectorOf(pages);
  const resumed = runOf({
    known: knownOf([
      ["old.md", "v1"],
      ["a.md", "v1"],
    ]),
    cursor: partial.cursor,
  });
  const done = await run(second.connector, resumed);
  assert.deepEqual(
    second.listed.map((entry) => entry.state),
    [1],
  );
  assert.deepEqual(second.fetched, ["b.md"]);
  assert.deepEqual(resumed.removed, [["old.md"]]);
  assert.equal(done.more, false);
});

test("a lost lease stops the run without removals or re-queueing", async () => {
  const { connector, fetched } = connectorOf([{ items: [item("a.md", "v1"), item("b.md", "v1")], next: null }]);
  let clock = 0;
  const harness = runOf({ known: knownOf([["old.md", "v1"]]), heartbeat: () => false });
  const result = await run(connector, harness, {
    now: () => clock,
    run: {
      ...harness.run,
      upsert: async (doc) => {
        clock += 60_000;
        harness.upserted.push(doc);
        return "added";
      },
    },
  });
  assert.deepEqual(fetched, ["a.md"]);
  assert.equal(result.more, false);
  assert.deepEqual(harness.removed, []);
});

test("a full storage limit stops the run after saving the cursor and surfaces the code", async () => {
  const { connector } = connectorOf([{ items: [item("a.md", "v1"), item("b.md", "v1")], next: null }]);
  const harness = runOf({ known: knownOf([["old.md", "v1"]]) });
  harness.run.upsert = async () => {
    throw new Error("STORAGE_LIMIT_REACHED");
  };
  await assert.rejects(run(connector, harness), /STORAGE_LIMIT_REACHED/);
  assert.equal(harness.cursors.length, 1);
  assert.deepEqual(harness.removed, []);
});

test("an authentication failure while downloading ends the run with the connection code", async () => {
  const { connector } = connectorOf([{ items: [item("a.md", "v1")], next: null }], {
    fail: new Set(["a.md"]),
    failCode: new SyncError("CONNECTION_REJECTED", 401),
  });
  const harness = runOf({});
  await assert.rejects(run(connector, harness), /CONNECTION_REJECTED/);
});

test("an empty listing never wipes the documents of a source", async () => {
  const { connector } = connectorOf([{ items: [], next: null }]);
  const harness = runOf({ known: knownOf([["a.md", "v1"]]) });
  const result = await run(connector, harness);
  assert.deepEqual(harness.removed, []);
  assert.equal(result.stats.removed, 0);
});

test("delta connectors remove reported deletions, keep the delta token, and restart fully when it expires", async () => {
  const first = connectorOf([{ items: [item("a.md", "v1")], next: null, delta: "token-1" }], { delta: true });
  const harness = runOf({});
  const initial = await run(first.connector, harness);
  assert.equal(parseCursor(initial.cursor).delta, "token-1");

  const incremental = connectorOf([{ items: [item("b.md", "v1")], removed: ["a.md", "unknown"], next: null, delta: "token-2" }], {
    delta: true,
  });
  const next = runOf({
    known: knownOf([
      ["a.md", "v1"],
      ["keep.md", "v1"],
    ]),
    cursor: initial.cursor,
  });
  const result = await run(incremental.connector, next);
  assert.deepEqual(incremental.listed[0], { state: null, delta: "token-1" });
  assert.deepEqual(next.removed, [["a.md"]]);
  assert.equal(parseCursor(result.cursor).delta, "token-2");

  const expired = connectorOf([{ items: [item("keep.md", "v1")], next: null, delta: "token-3" }], {
    delta: true,
    listError: (_state, delta) => (delta ? new SyncError("SYNC_GONE", 410) : null),
  });
  const restart = runOf({
    known: knownOf([
      ["keep.md", "v1"],
      ["stale.md", "v1"],
    ]),
    cursor: result.cursor,
  });
  const resynced = await run(expired.connector, restart);
  assert.deepEqual(
    expired.listed.map((entry) => entry.delta),
    ["token-2", null],
  );
  assert.deepEqual(restart.removed, [["stale.md"]]);
  assert.equal(parseCursor(resynced.cursor).delta, "token-3");
});
