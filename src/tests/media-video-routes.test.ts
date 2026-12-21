import { API_KEY, gateway, gatewayRequest, groupRow, resetGateway, type UpstreamCall } from "./support/gateway-harness";
import { recordedDb, type DbCall } from "./support/recorded-db";
import { rowMatches } from "./support/recorded-where";
import assert from "node:assert/strict";
import { test } from "bun:test";
import type { JsonMap } from "@/types/gateway";

type Row = {
  id: string;
  kind: string;
  owner: string;
  filename: string;
  purpose: string;
  contentType: string;
  bytes: number;
  payload: Uint8Array | null;
  meta: unknown;
  createdAt: Date;
};

const OWNER = "key-1";
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const rows = new Map<string, Row>();
const forms: FormData[] = [];
let nextId = 0;

const harnessFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (init?.body instanceof FormData) forms.push(init.body);
  return harnessFetch(input, init);
}) as typeof fetch;

function matching(call: DbCall): Row[] {
  return [...rows.values()].filter((row) => rowMatches(row, call.where));
}

function limitOf(call: DbCall): number {
  const step = call.steps.findLast((entry) => entry.method === "limit");
  return typeof step?.args[0] === "number" ? step.args[0] : Infinity;
}

function sortedBy(call: DbCall, list: Row[]): Row[] {
  const step = call.steps.find((entry) => entry.method === "orderBy");
  const keys = ((Array.isArray(step?.args[0]) ? step.args[0] : step ? [step.args[0]] : []) as { field: string; op: string }[]).filter(
    (key) => key && typeof key.field === "string",
  );
  const value = (row: Row, field: string) => {
    const raw = row[field as keyof Row];
    return raw instanceof Date ? raw.getTime() : String(raw);
  };
  return [...list].sort((a, b) => {
    for (const key of keys) {
      const left = value(a, key.field);
      const right = value(b, key.field);
      if (left === right) continue;
      const ascending = left < right ? -1 : 1;
      return key.op === "desc" ? -ascending : ascending;
    }
    return 0;
  });
}

function insert(data: Partial<Row>): Row {
  const id = data.id ?? `obj-${(nextId += 1)}`;
  if (rows.has(id)) throw Object.assign(new Error("duplicate key value violates unique constraint"), { sqlState: "23505" });
  const row: Row = {
    id,
    kind: data.kind ?? "",
    owner: data.owner ?? "",
    filename: data.filename ?? "",
    purpose: data.purpose ?? "",
    contentType: data.contentType ?? "",
    bytes: data.bytes ?? 0,
    payload: data.payload ?? null,
    meta: data.meta ?? {},
    createdAt: data.createdAt ?? new Date(Date.UTC(2026, 11, 16, 12, 0, nextId)),
  };
  rows.set(id, row);
  return { ...row };
}

const storedObject = {
  first: (call: DbCall) => {
    const [row] = matching(call);
    return row ? { ...row } : null;
  },
  all: (call: DbCall) =>
    sortedBy(call, matching(call))
      .slice(0, limitOf(call))
      .map((row) => ({ ...row })),
  aggregate: (call: DbCall) => ({ rows: matching(call).length }),
  create: (call: DbCall) => insert(call.data as Partial<Row>),
  update: (call: DbCall) => {
    const [row] = matching(call);
    if (!row) return null;
    Object.assign(row, call.data);
    return { ...row };
  },
  updateAndCount: (call: DbCall) => {
    const hit = matching(call);
    for (const row of hit) Object.assign(row, call.data);
    return hit.length;
  },
  delete: (call: DbCall) => {
    const [row] = matching(call);
    if (row) rows.delete(row.id);
    return row ?? null;
  },
  deleteAndCount: (call: DbCall) => {
    const hit = matching(call);
    for (const row of hit) rows.delete(row.id);
    return hit.length;
  },
};

function setup(reply: (call: UpstreamCall) => Response | Promise<Response>) {
  resetGateway();
  rows.clear();
  forms.length = 0;
  nextId = 0;
  for (const model of ["sora-2", "veo-3.1-generate-preview"]) gateway.groups.set(model, groupRow(model));
  gateway.reply = reply;
  recordedDb.handlers = { StoredObject: storedObject };
}

function videoRow(id: string, owner: string, json: JsonMap, createdAt: Date, change: Partial<Row> = {}): Row {
  return insert({
    id,
    kind: "video",
    owner,
    contentType: "application/json",
    payload: new Uint8Array(Buffer.from(JSON.stringify(json))),
    meta: { model: "sora-2", upstream_id: `up-${id}` },
    createdAt,
    ...change,
  });
}

async function bookedLogs(count = 1): Promise<JsonMap[]> {
  for (let wait = 0; wait < 400 && recordedDb.called("RequestLog", "create").length < count; wait++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return recordedDb.called("RequestLog", "create").map((call) => call.data as JsonMap);
}

function mediaOf(log: JsonMap | undefined): JsonMap {
  return (log?.media ?? {}) as JsonMap;
}

function listRequest(search: string): Request {
  return new Request(`http://hub.local/api/v1/videos${search}`, { headers: { authorization: `Bearer ${API_KEY}` } });
}

function videoForm(file: Uint8Array<ArrayBuffer>): FormData {
  const form = new FormData();
  form.set("model", "sora-2");
  form.set("prompt", "a cat on a desk");
  form.set("seconds", "8");
  form.set("size", "1280x720");
  form.set("fallbacks", "veo-3.1-generate-preview");
  form.set("input_reference", new Blob([file], { type: "image/png" }), "ref.png");
  return form;
}

function multipart(form: FormData, headers: Record<string, string> = {}): Request {
  return new Request("http://hub.local/api/v1/videos", {
    method: "POST",
    headers: { authorization: `Bearer ${API_KEY}`, ...headers },
    body: form,
  });
}

test("a created video is booked from the seconds and size the upstream answered", async () => {
  setup(() => Response.json({ id: "up-1", object: "video", status: "queued", model: "sora-2", seconds: "8", size: "1280x720" }));
  const { POST } = await import("@/app/api/v1/videos/route");
  const res = await POST(gatewayRequest("/api/v1/videos", { model: "sora-2", prompt: "a cat", seconds: "4", size: "720x1280" }));
  assert.equal(res.status, 200);
  const body = (await res.json()) as JsonMap;
  assert.equal(body.status, "queued");
  assert.ok(rows.has(String(body.id)));
  const [log] = await bookedLogs();
  const media = mediaOf(log);
  assert.equal(media.operation, "video.generation");
  assert.equal(media.source, "reference");
  assert.equal(media.estimated, false);
  assert.deepEqual(media.lines, [
    { unit: "second", quantity: 8, price: 0.1, cost: 0.8, match: { size: "1280x720", resolution: "720p" } },
  ]);
  assert.equal(Number(log?.cost), 0.8);
});

test("a create answer that already failed is stored and answered but not charged", async () => {
  setup(() => Response.json({ id: "up-2", object: "video", status: "failed", seconds: "8", error: { code: "moderation_blocked" } }));
  const { POST } = await import("@/app/api/v1/videos/route");
  const res = await POST(gatewayRequest("/api/v1/videos", { model: "sora-2", prompt: "a cat", seconds: "8" }));
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as JsonMap).status, "failed");
  const [log] = await bookedLogs();
  assert.equal(Number(log?.cost), 0);
  assert.deepEqual(mediaOf(log).lines, []);
  assert.equal(mediaOf(log).source, "none");
});

test("without seconds in the answer or the request the registry default is booked as an estimate", async () => {
  setup(() => Response.json({ id: "up-3", object: "video", status: "queued" }));
  const { POST } = await import("@/app/api/v1/videos/route");
  await POST(gatewayRequest("/api/v1/videos", { model: "veo-3.1-generate-preview", prompt: "waves" }));
  const [log] = await bookedLogs();
  const media = mediaOf(log);
  assert.equal(media.estimated, true);
  assert.deepEqual(
    (media.lines as JsonMap[]).map((line) => [line.quantity, line.price, line.cost]),
    [[8, 0.4, 3.2]],
  );
});

test("an Idempotency-Key replay answers the stored video without a second upstream call or booking", async () => {
  setup(() => Response.json({ id: "up-4", object: "video", status: "queued", seconds: "4", size: "720x1280" }));
  const { POST } = await import("@/app/api/v1/videos/route");
  const send = () => POST(gatewayRequest("/api/v1/videos", { model: "sora-2", prompt: "a cat" }, { "Idempotency-Key": "video-once" }));
  const first = await send();
  const firstBody = await first.json();
  await bookedLogs();
  const second = await send();
  assert.equal(second.headers.get("Idempotent-Replayed"), "true");
  assert.deepEqual(await second.json(), firstBody);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(gateway.upstream.length, 1);
  assert.equal(recordedDb.called("RequestLog", "create").length, 1);
  assert.equal(recordedDb.called("SpendEvent", "create").length <= 1, true);
});

test("multipart creates forward the input_reference file and honor Idempotency-Key by file content", async () => {
  setup(() => Response.json({ id: "up-5", object: "video", status: "queued", seconds: "8", size: "1280x720" }));
  const { POST } = await import("@/app/api/v1/videos/route");
  const created = await POST(multipart(videoForm(PNG), { "Idempotency-Key": "upload-once" }));
  assert.equal(created.status, 200);
  const [sent] = forms;
  assert.ok(sent);
  assert.equal(sent.get("model"), "sora-2");
  assert.equal(sent.get("prompt"), "a cat on a desk");
  assert.equal(sent.get("seconds"), "8");
  assert.equal(sent.get("fallbacks"), null);
  const file = sent.get("input_reference") as File;
  assert.equal(file.name, "ref.png");
  assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], [...PNG]);
  const [log] = await bookedLogs();
  assert.equal(Number(log?.cost), 0.8);

  const replay = await POST(multipart(videoForm(PNG), { "Idempotency-Key": "upload-once" }));
  assert.equal(replay.headers.get("Idempotent-Replayed"), "true");
  const changed = await POST(multipart(videoForm(new Uint8Array([1, 2, 3])), { "Idempotency-Key": "upload-once" }));
  assert.equal(changed.status, 409);
  assert.equal(((await changed.json()) as { error: { code: string } }).error.code, "idempotency_key_reused");
  assert.equal(gateway.upstream.length, 1);
  assert.equal(recordedDb.called("RequestLog", "create").length, 1);
});

test("a remix is booked from its answer, else the source video's seconds and size", async () => {
  setup(() => Response.json({ id: "up-remix", object: "video", status: "queued" }));
  videoRow("vid-src", OWNER, { id: "up-vid-src", status: "completed", seconds: "12", size: "720x1280" }, new Date());
  const { POST } = await import("@/app/api/v1/videos/[id]/remix/route");
  const res = await POST(gatewayRequest("/api/v1/videos/vid-src/remix", { prompt: "make it dusk" }), {
    params: Promise.resolve({ id: "vid-src" }),
  });
  assert.equal(res.status, 200);
  assert.equal(gateway.upstream[0]?.url, "https://upstream.test/v1/videos/up-vid-src/remix");
  const [log] = await bookedLogs();
  const media = mediaOf(log);
  assert.equal(media.operation, "video.remix");
  assert.deepEqual(media.lines, [
    { unit: "second", quantity: 12, price: 0.1, cost: 1.2, match: { size: "720x1280", resolution: "720p" } },
  ]);
});

test("the video list shows only the caller's own videos, newest first, with cursor paging", async () => {
  setup(() => Response.json({ unexpected: true }));
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 16, 10, minute));
  videoRow("v1", OWNER, { id: "up-v1", object: "video", status: "completed", created_at: 1 }, at(1));
  videoRow("v2", OWNER, { id: "up-v2", object: "video", status: "in_progress", media_file: { file_id: "f1" } }, at(2));
  videoRow("v3", OWNER, { id: "up-v3", object: "video", status: "queued" }, at(3));
  videoRow("theirs", "key-2", { id: "up-theirs", status: "completed" }, at(4));
  videoRow("shared", "", { id: "up-shared", status: "completed" }, at(5));
  insert({ id: "file-1", kind: "file", owner: OWNER, createdAt: at(6) });
  const { GET } = await import("@/app/api/v1/videos/route");

  const first = (await (await GET(listRequest("?limit=2"))).json()) as JsonMap & { data: JsonMap[] };
  assert.deepEqual(
    first.data.map((video) => [video.id, video.status]),
    [
      ["v3", "queued"],
      ["v2", "in_progress"],
    ],
  );
  assert.deepEqual([first.object, first.first_id, first.last_id, first.has_more], ["list", "v3", "v2", true]);
  assert.equal("media_file" in first.data[1]!, false);
  assert.equal(first.data[0]?.created_at, Math.floor(at(3).getTime() / 1000));

  const next = (await (await GET(listRequest("?limit=2&after=v2"))).json()) as JsonMap & { data: JsonMap[] };
  assert.deepEqual(
    next.data.map((video) => video.id),
    ["v1"],
  );
  assert.deepEqual([next.first_id, next.last_id, next.has_more], ["v1", "v1", false]);
  assert.equal(next.data[0]?.created_at, 1);

  const ascending = (await (await GET(listRequest("?order=asc"))).json()) as { data: JsonMap[]; has_more: boolean };
  assert.deepEqual(
    ascending.data.map((video) => video.id),
    ["v1", "v2", "v3"],
  );
  assert.equal(ascending.has_more, false);
  assert.equal(gateway.upstream.length, 0);
});

test("the video list refuses bad paging parameters and cursors of other callers", async () => {
  setup(() => Response.json({}));
  videoRow("theirs", "key-2", { id: "up-theirs" }, new Date());
  const { GET } = await import("@/app/api/v1/videos/route");
  for (const [search, param] of [
    ["?limit=0", "limit"],
    ["?limit=101", "limit"],
    ["?limit=ten", "limit"],
    ["?order=sideways", "order"],
    ["?after=theirs", "after"],
  ] as const) {
    const res = await GET(listRequest(search));
    assert.equal(res.status, 400, search);
    const body = (await res.json()) as { error: { code: string; param: string } };
    assert.deepEqual([body.error.code, body.error.param], ["invalid_request", param], search);
  }
  const empty = (await (await GET(listRequest(""))).json()) as JsonMap;
  assert.deepEqual(empty, { object: "list", data: [], first_id: null, last_id: null, has_more: false });
  const unauthenticated = await GET(new Request("http://hub.local/api/v1/videos"));
  assert.equal(unauthenticated.status, 401);
});
