import { API_KEY, gateway, gatewayRequest, groupRow, resetGateway, type UpstreamCall } from "./support/gateway-harness";
import { recordedDb, type DbCall } from "./support/recorded-db";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { forgetMediaPrices } from "@/lib/gateway/media/media-price-cache";
import type { JsonMap } from "@/types/gateway";

const IMAGEN = "imagen";
const GPT_IMAGE = "gpt-image-1";
const DALLE = "dall-e-2";

function route(alias: string, model: string) {
  const row = groupRow(alias);
  row.deployments[0]!.model = model;
  return row;
}

function setup(reply: (call: UpstreamCall) => Response | Promise<Response>, prices: { alias: string; rates: unknown }[] = []) {
  resetGateway();
  gateway.groups.set(IMAGEN, route(IMAGEN, "imagen-4.0-generate-001"));
  gateway.groups.set(GPT_IMAGE, route(GPT_IMAGE, "gpt-image-1"));
  gateway.groups.set(DALLE, route(DALLE, "dall-e-2"));
  recordedDb.handlers.MediaPrice = { all: () => prices };
  forgetMediaPrices();
  gateway.reply = reply;
}

beforeEach(() => setup(() => Response.json({})));

async function bookedLogs(count = 1): Promise<JsonMap[]> {
  for (let wait = 0; wait < 400 && recordedDb.called("RequestLog", "create").length < count; wait++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return recordedDb.called("RequestLog", "create").map((call) => call.data as JsonMap);
}

function mediaOf(log: JsonMap | undefined): JsonMap {
  return (log?.media ?? {}) as JsonMap;
}

function spendOf(model: string): number[] {
  return recordedDb
    .called(model, "increment")
    .map((call: DbCall) => (call.args[1] as { spend: number }).spend);
}

function imageAnswer(count: number, extra: JsonMap = {}): Response {
  return Response.json({ created: 1, data: Array.from({ length: count }, (_, index) => ({ b64_json: `img${index}` })), ...extra });
}

test("an image generation is booked at the reference per-image rate everywhere recordUsage writes", async () => {
  setup(() => imageAnswer(2));
  const { POST } = await import("@/app/api/v1/images/generations/route");
  const res = await POST(gatewayRequest("/api/v1/images/generations", { model: IMAGEN, prompt: "a lighthouse", n: 2 }));
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { data: unknown[] }).data.length, 2);
  const [log] = await bookedLogs();
  assert.equal(log?.endpoint, "/api/v1/images/generations");
  assert.equal(log?.upstreamModel, "imagen-4.0-generate-001");
  assert.equal(Number(log?.cost), 0.08);
  assert.deepEqual(log?.media, {
    modality: "image",
    operation: "image.generation",
    source: "reference",
    estimated: false,
    currency: "USD",
    lines: [{ unit: "image", quantity: 2, price: 0.04, cost: 0.08, match: { size: "1024x1024" } }],
    purchase: 0.08,
    listed: 0.08,
    markupPercent: 0,
    cost: 0.08,
  });
  const [spend] = recordedDb.called("SpendEvent", "create");
  assert.equal((spend?.data as JsonMap).cost, "0.08");
  const [daily] = recordedDb.called("UsageDaily", "add");
  assert.equal((daily?.data as JsonMap).cost, 0.08);
  assert.equal((daily?.data as JsonMap).purchaseCost, 0.08);
  assert.deepEqual(spendOf("VirtualKey"), [0.08]);
  assert.equal(gateway.upstream[0]?.body?.model, "imagen-4.0-generate-001");
});

test("an operator price replaces the reference rate and markup applies on top", async () => {
  setup(() => imageAnswer(1, { size: "1024x1024" }), [{ alias: IMAGEN, rates: [{ unit: "image", price: 0.05 }] }]);
  recordedDb.handlers.PriceMarkup = {
    all: () => [{ id: "m1", orgId: null, teamId: null, projectId: null, model: "", percent: "10" }],
  };
  const { POST } = await import("@/app/api/v1/images/generations/route");
  await POST(gatewayRequest("/api/v1/images/generations", { model: IMAGEN, prompt: "a lighthouse" }));
  const [log] = await bookedLogs();
  const media = mediaOf(log);
  assert.equal(media.source, "operator");
  assert.equal(media.listed, 0.05);
  assert.equal(media.purchase, 0.04);
  assert.equal(media.markupPercent, 10);
  assert.equal(Math.round(Number(media.cost) * 1e9) / 1e9, 0.055);
  assert.equal(Number(log?.cost), media.cost);
  const [daily] = recordedDb.called("UsageDaily", "add");
  assert.equal((daily?.data as JsonMap).purchaseCost, 0.04);
});

test("a token-priced image model books the reported tokens in the token columns and at token rates", async () => {
  const usage = { input_tokens: 50, output_tokens: 4160, total_tokens: 4210, input_tokens_details: { text_tokens: 40, image_tokens: 10 } };
  setup(() => imageAnswer(1, { size: "1024x1024", quality: "high", usage }));
  const { POST } = await import("@/app/api/v1/images/generations/route");
  await POST(gatewayRequest("/api/v1/images/generations", { model: GPT_IMAGE, prompt: "a lighthouse", quality: "high" }));
  const [log] = await bookedLogs();
  assert.equal(log?.promptTokens, 50);
  assert.equal(log?.completionTokens, 4160);
  const media = mediaOf(log);
  assert.equal(media.source, "reference");
  assert.equal(media.cost, 0.1667);
  assert.deepEqual(
    (media.lines as JsonMap[]).map((line) => [line.unit, line.quantity, line.cost]),
    [
      ["image", 1, 0],
      ["input_token", 40, 0.0002],
      ["input_token", 10, 0.0001],
      ["output_token", 4160, 0.1664],
    ],
  );
});

test("multipart edits forward the form untouched and book the answered image count", async () => {
  setup(() => imageAnswer(3));
  const form = new FormData();
  form.set("model", IMAGEN);
  form.set("prompt", "make it blue");
  form.set("n", "4");
  form.set("image", new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }), "in.png");
  const { POST } = await import("@/app/api/v1/images/edits/route");
  const res = await POST(new Request("http://hub.local/api/v1/images/edits", { method: "POST", headers: { authorization: `Bearer ${API_KEY}` }, body: form }));
  assert.equal(res.status, 200);
  const [log] = await bookedLogs();
  const media = mediaOf(log);
  assert.equal(media.operation, "image.edit");
  assert.deepEqual(media.lines, [{ unit: "image", quantity: 3, price: 0.04, cost: 0.12, match: { size: "1024x1024" } }]);
  assert.equal(Number(log?.cost), 0.12);
});

test("variations without known rates or tokens are booked with a zero media capture", async () => {
  setup(() => imageAnswer(2));
  const { POST } = await import("@/app/api/v1/images/variations/route");
  const res = await POST(gatewayRequest("/api/v1/images/variations", { model: DALLE, n: 2, size: "512x512" }));
  assert.equal(res.status, 200);
  const [log] = await bookedLogs();
  assert.equal(Number(log?.cost), 0);
  assert.deepEqual(log?.media, {
    modality: "image",
    operation: "image.variation",
    source: "none",
    estimated: false,
    currency: "USD",
    lines: [{ unit: "image", quantity: 2, price: 0, cost: 0, match: { size: "512x512", quality: "standard" } }],
    purchase: 0,
    listed: 0,
    markupPercent: 0,
    cost: 0,
  });
  assert.equal(recordedDb.called("SpendEvent", "create").length, 0);
});

test("a failing price store still books the served image at the reference rate", async () => {
  setup(() => imageAnswer(1));
  recordedDb.handlers.MediaPrice = {
    all: () => {
      throw new Error("database unavailable");
    },
  };
  forgetMediaPrices();
  const { POST } = await import("@/app/api/v1/images/generations/route");
  const res = await POST(gatewayRequest("/api/v1/images/generations", { model: IMAGEN, prompt: "a lighthouse" }));
  assert.equal(res.status, 200);
  const [log] = await bookedLogs();
  assert.equal(Number(log?.cost), 0.04);
  assert.equal(mediaOf(log).source, "reference");
});

test("upstream errors keep their status and are booked without a media capture", async () => {
  setup(() => Response.json({ error: { message: "prompt rejected", type: "invalid_request_error" } }, { status: 400 }));
  const { POST } = await import("@/app/api/v1/images/generations/route");
  const res = await POST(gatewayRequest("/api/v1/images/generations", { model: IMAGEN, prompt: "x" }));
  assert.equal(res.status, 400);
  const [log] = await bookedLogs();
  assert.equal(log?.status, 400);
  assert.equal(log?.outcome, "error");
  assert.equal(log?.media, undefined);
});

test("a per-request cost cap refuses an image request whose planned cost is too high", async () => {
  setup(() => imageAnswer(4));
  const { POST } = await import("@/app/api/v1/images/generations/route");
  const res = await POST(
    gatewayRequest("/api/v1/images/generations", { model: IMAGEN, prompt: "x", n: 4 }, { "x-hub-max-cost": "0.1" }),
  );
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: { code: string; message: string } };
  assert.equal(body.error.code, "cost_limit_exceeded");
  assert.match(body.error.message, /0\.160000/);
  assert.equal(gateway.upstream.length, 0);
  const allowed = await POST(
    gatewayRequest("/api/v1/images/generations", { model: IMAGEN, prompt: "x", n: 2 }, { "x-hub-max-cost": "0.1" }),
  );
  assert.equal(allowed.status, 200);
});

test("streamed generations book the completed event with its size, quality, and usage", async () => {
  const events = [
    `event: image_generation.partial_image\ndata: ${JSON.stringify({ type: "image_generation.partial_image", b64_json: "p", partial_image_index: 0 })}\n\n`,
    `event: image_generation.completed\ndata: ${JSON.stringify({
      type: "image_generation.completed",
      b64_json: "final",
      size: "1024x1024",
      quality: "low",
      usage: { input_tokens: 10, output_tokens: 372, input_tokens_details: { text_tokens: 10, image_tokens: 0 } },
    })}\n\n`,
  ].join("");
  setup(() => new Response(events, { headers: { "content-type": "text/event-stream" } }));
  const { POST } = await import("@/app/api/v1/images/generations/route");
  const res = await POST(gatewayRequest("/api/v1/images/generations", { model: GPT_IMAGE, prompt: "x", stream: true, partial_images: 1 }));
  assert.match(await res.text(), /image_generation\.completed/);
  const [log] = await bookedLogs();
  assert.equal(log?.status, 200);
  assert.equal(log?.promptTokens, 10);
  assert.equal(log?.completionTokens, 372);
  const media = mediaOf(log);
  assert.equal(media.estimated, true);
  assert.deepEqual(
    (media.lines as JsonMap[]).map((line) => [line.unit, line.quantity, line.cost]),
    [
      ["image", 1, 0],
      ["input_token", 10, 0.00005],
      ["output_token", 372, 0.01488],
    ],
  );
  assert.equal(Number(log?.cost), 0.01493);
});
