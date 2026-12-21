import { recordedDb } from "./support/recorded-db";
import assert from "node:assert/strict";
import { test, beforeEach } from "bun:test";
import { capRequestCost, costFilter, estimateCost, estimateMediaCost, requestTokens } from "@/lib/gateway/billing/cost-cap";
import { holdRequestBudget } from "@/lib/gateway/billing/hold-request";
import { GateError } from "@/lib/gateway/errors";
import { measureTranscription } from "@/lib/gateway/media/audio-usage";
import { measureImages, plannedImages } from "@/lib/gateway/media/image-usage";
import { mediaCharge } from "@/lib/gateway/media/media-meter";
import { mediaSpecFor } from "@/lib/gateway/media/media-models";
import { forgetMediaPrices, operatorRates } from "@/lib/gateway/media/media-price-cache";
import { cachedOperatorRates } from "@/lib/gateway/media/media-price-snapshot";
import { normalizeRates, priceMeasure } from "@/lib/gateway/media/media-rates";
import { MEDIA_ENDPOINTS, mediaRouteOf, modalityOf } from "@/lib/gateway/media/media-routes";
import { IMAGE_MODELS } from "@/lib/gateway/media/registry-image";
import { mediaRatesSchema } from "@/schemas/media";
import type { HoldPlan } from "@/types/billing";
import type { Principal } from "@/types/gateway";
import type { MediaMeasure, MediaRate } from "@/types/media";
import type { ResolvedDeployment, ResolvedModelGroup } from "@/types/routing";

const DALLE_RATES: MediaRate[] = [
  { unit: "image", price: 0.03 },
  { unit: "image", price: 0.04, match: { size: "1024x1024", quality: "standard" } },
  { unit: "image", price: 0.08, match: { size: "1024x1024", quality: "hd" } },
  { unit: "image", price: 0.12, match: { size: "1792x1024", quality: "hd" } },
];

function deployment(model: string, kind = "openai"): ResolvedDeployment {
  return {
    id: `${model}-route`,
    kind,
    base_url: "https://upstream.test/v1",
    model,
    weight: 1,
    cost_input_per_1k: 0,
    cost_output_per_1k: 0,
    provider_id: "",
  };
}

function group(alias: string, deployments: ResolvedDeployment[]): ResolvedModelGroup {
  return {
    alias,
    strategy: "least_inflight",
    billing_mode: "routed",
    price_input_per_1k: 0,
    price_output_per_1k: 0,
    price_time_zone: "UTC",
    price_windows: [],
    overflow_group: "",
    num_retries: 0,
    fallback_groups: [],
    deployments,
    mapped: deployments,
    session_affinity: false,
  };
}

function principal(endpoint: string): Principal {
  return {
    actor: "key-1",
    teamId: "",
    orgId: "",
    userId: "",
    memberId: "",
    models: [],
    routeLimits: {},
    key: { token_id: "key-1", project_id: "" } as Principal["key"],
    trace: {
      endpoint,
      piiMode: "",
      piiInput: new Set(),
      piiOutput: new Set(),
      guardInput: new Set(),
      guardOutput: new Set(),
      guardBlocked: false,
    },
  };
}

function images(quantity: number, match = {}): MediaMeasure {
  return { operation: "image.generation", quantities: [{ unit: "image", quantity, match }] };
}

function storedPrices(rows: { alias: string; rates: unknown }[]): void {
  recordedDb.reset({ MediaPrice: { all: () => rows } });
  forgetMediaPrices();
}

beforeEach(() => storedPrices([]));

test("the most specific matching rate wins, matching ignores case, and unpriced quantities stay as zero lines", () => {
  const measure: MediaMeasure = {
    operation: "image.generation",
    quantities: [
      { unit: "image", quantity: 2, match: { size: "1024X1024", quality: "HD" } },
      { unit: "image", quantity: 1, match: { size: "512x512" } },
      { unit: "second", quantity: 4 },
    ],
  };
  const priced = priceMeasure(measure, [...DALLE_RATES].reverse());
  assert.deepEqual(priced.lines, [
    { unit: "image", quantity: 2, price: 0.08, cost: 0.16, match: { size: "1024X1024", quality: "HD" } },
    { unit: "image", quantity: 1, price: 0.03, cost: 0.03, match: { size: "512x512" } },
    { unit: "second", quantity: 4, price: 0, cost: 0 },
  ]);
  assert.equal(priced.total, 0.19);
});

test("a rate whose match key the quantity lacks never applies", () => {
  const priced = priceMeasure(images(1), [{ unit: "image", price: 0.5, match: { size: "1024x1024" } }]);
  assert.deepEqual(priced.lines, [{ unit: "image", quantity: 1, price: 0, cost: 0 }]);
});

test("rate validation enforces count, bounds, units, match values, and unique unit and match pairs", () => {
  assert.equal(mediaRatesSchema.safeParse([{ unit: "image", price: 0.04, match: { size: "1024x1024" } }]).success, true);
  const refused: unknown[] = [
    [],
    Array.from({ length: 65 }, (_, index) => ({ unit: "image", price: index, match: { size: `s${index}` } })),
    [{ unit: "image", price: -0.01 }],
    [{ unit: "image", price: 10_000.01 }],
    [{ unit: "image", price: Number.POSITIVE_INFINITY }],
    [{ unit: "pixel", price: 1 }],
    [{ unit: "image", price: 1, match: { size: "" } }],
    [{ unit: "image", price: 1, match: { size: "x".repeat(41) } }],
    [{ unit: "image", price: 1, match: { colour: "red" } }],
    [{ unit: "input_token", price: 1, match: { token: "video" } }],
    [
      { unit: "image", price: 1, match: { size: "1024x1024" } },
      { unit: "image", price: 2, match: { size: "1024X1024" } },
    ],
    [
      { unit: "image", price: 1 },
      { unit: "image", price: 2 },
    ],
  ];
  for (const input of refused) assert.equal(mediaRatesSchema.safeParse(input).success, false, JSON.stringify(input).slice(0, 80));
  assert.equal(
    mediaRatesSchema.safeParse([
      { unit: "image", price: 10_000 },
      { unit: "second", price: 0 },
    ]).success,
    true,
  );
  assert.throws(() => normalizeRates([{ unit: "image", price: -1 }]));
  assert.deepEqual(normalizeRates([{ unit: "image", price: 0.05, match: { size: " 1024x1024 " } }]), [
    { unit: "image", price: 0.05, match: { size: "1024x1024" } },
  ]);
});

test("media routes resolve raw and logical endpoints, including remix ids", () => {
  assert.equal(mediaRouteOf("/api/v1/images/generations")?.operation, "image.generation");
  assert.equal(mediaRouteOf("/v1/images/edits")?.operation, "image.edit");
  assert.equal(mediaRouteOf("/api/v1/videos/video_123/remix")?.operation, "video.remix");
  assert.equal(mediaRouteOf("/api/v1/videos/video_123"), null);
  assert.equal(mediaRouteOf("/api/v1/chat/completions"), null);
  assert.equal(modalityOf("audio.translation"), "audio");
  assert.equal(MEDIA_ENDPOINTS.length, 8);
});

test("the registry matches upstream ids with provider prefixes and orders specific entries first", () => {
  assert.equal(mediaSpecFor(["imagen-4.0-ultra-generate-001"])?.id, "google/imagen-4-ultra");
  assert.equal(mediaSpecFor(["publishers/google/models/imagen-4.0-fast-generate-001"])?.id, "google/imagen-4-fast");
  assert.equal(mediaSpecFor(["imagen-4.0-generate-001"])?.id, "google/imagen-4");
  assert.equal(mediaSpecFor(["openai/gpt-image-1"])?.id, "openai/gpt-image-1");
  assert.equal(mediaSpecFor(["gpt-image-1-mini"])?.id, "openai/gpt-image-1-mini");
  assert.equal(mediaSpecFor(["gpt-image-2.6-sunburst"])?.id, "openai/gpt-image-2.6");
  assert.equal(mediaSpecFor(["grok-imagine-image-2.0"])?.id, "xai/grok-imagine-image-2");
  assert.equal(mediaSpecFor(["my-local-sd", "dall-e-3"])?.id, "openai/dall-e-3");
  assert.equal(mediaSpecFor(["gpt-4o"]), null);
  for (const spec of IMAGE_MODELS) {
    assert.equal(spec.asOf === "", spec.rates.length === 0, spec.id);
    if (spec.rates.length) assert.equal(mediaRatesSchema.safeParse(spec.rates).success, true, spec.id);
  }
});

test("measureImages counts answered images and takes size and quality from the answer before the request", () => {
  const answer = { data: [{ b64_json: "a" }, { b64_json: "b" }], size: "1536x1024", quality: "High" };
  assert.deepEqual(measureImages("image.generation", { n: 4, size: "1024x1024", quality: "low" }, answer), {
    operation: "image.generation",
    quantities: [{ unit: "image", quantity: 2, match: { size: "1536x1024", quality: "high" } }],
  });
  assert.deepEqual(measureImages("image.edit", { n: "3", size: "1024x1024" }, { usage: {} }), {
    operation: "image.edit",
    quantities: [{ unit: "image", quantity: 3, match: { size: "1024x1024" } }],
    estimated: true,
  });
});

test("measureImages splits reported token usage into text and image tokens", () => {
  const answer = {
    data: [{ b64_json: "a" }],
    usage: {
      input_tokens: 50,
      output_tokens: 4160,
      total_tokens: 4210,
      input_tokens_details: { text_tokens: 40, image_tokens: 10 },
    },
  };
  assert.deepEqual(measureImages("image.edit", { prompt: "x" }, answer).quantities, [
    { unit: "image", quantity: 1, match: {} },
    { unit: "input_token", quantity: 40, match: { token: "text" } },
    { unit: "input_token", quantity: 10, match: { token: "image" } },
    { unit: "output_token", quantity: 4160, match: { token: "image" } },
  ]);
  assert.deepEqual(measureImages("image.generation", {}, { data: [{}], usage: { input_tokens: 7, output_tokens: 9 } }).quantities, [
    { unit: "image", quantity: 1, match: {} },
    { unit: "input_token", quantity: 7, match: { token: "text" } },
    { unit: "output_token", quantity: 9, match: { token: "image" } },
  ]);
});

test("without any loaded prices a failing price store read books the reference rates", async () => {
  assert.equal(cachedOperatorRates("imagen"), undefined);
  recordedDb.reset({
    MediaPrice: {
      all: () => {
        throw new Error("database unavailable");
      },
    },
  });
  await assert.rejects(operatorRates("imagen"));
  const charge = await mediaCharge({
    deployment: deployment("imagen-4.0-generate-001", "vertex"),
    alias: "imagen",
    operation: "image.generation",
    measure: images(1),
    usage: {},
  });
  assert.equal(charge.source, "reference");
  assert.equal(charge.listed, 0.04);
});

test("a per-image model is priced at reference rates when the operator set none", async () => {
  const charge = await mediaCharge({
    deployment: deployment("imagen-4.0-generate-001", "vertex"),
    alias: "imagen",
    operation: "image.generation",
    measure: images(2),
    usage: {},
  });
  assert.equal(charge.source, "reference");
  assert.equal(charge.listed, 0.08);
  assert.equal(charge.purchase, 0.08);
  assert.deepEqual(charge.lines, [{ unit: "image", quantity: 2, price: 0.04, cost: 0.08, match: { size: "1024x1024" } }]);
});

test("operator rates win over reference rates and the purchase stays at the reference cost", async () => {
  storedPrices([{ alias: "imagen", rates: [{ unit: "image", price: 0.05 }] }]);
  const charge = await mediaCharge({
    deployment: deployment("imagen-4.0-generate-001", "vertex"),
    alias: "imagen",
    operation: "image.generation",
    measure: images(2),
    usage: {},
  });
  assert.equal(charge.source, "operator");
  assert.equal(charge.listed, 0.1);
  assert.equal(charge.purchase, 0.08);
  assert.equal(recordedDb.called("MediaPrice", "all").length, 1);
});

test("operator rates that match no quantity fall back to the reference rates", async () => {
  storedPrices([{ alias: "imagen", rates: [{ unit: "second", price: 1 }] }]);
  const charge = await mediaCharge({
    deployment: deployment("imagen-4.0-generate-001", "vertex"),
    alias: "imagen",
    operation: "image.generation",
    measure: images(1),
    usage: {},
  });
  assert.equal(charge.source, "reference");
  assert.equal(charge.listed, 0.04);
});

test("a cost the provider reports wins over every rate", async () => {
  storedPrices([{ alias: "imagen", rates: [{ unit: "image", price: 0.05 }] }]);
  const charge = await mediaCharge({
    deployment: deployment("google/imagen-4.0-generate-001", "openrouter"),
    alias: "imagen",
    operation: "image.generation",
    measure: images(1),
    usage: { prompt_tokens: 3, cost: 0.0321 },
  });
  assert.equal(charge.source, "upstream");
  assert.equal(charge.listed, 0.0321);
  assert.equal(charge.purchase, 0.0321);
  assert.deepEqual(charge.lines, [{ unit: "image", quantity: 1, price: 0, cost: 0, match: { size: "1024x1024" } }]);
});

test("unknown models fall back to token pricing when tokens were reported, else to none", async () => {
  const tokens = await mediaCharge({
    deployment: deployment("local-diffusion", "openai_compat"),
    alias: "local-diffusion",
    operation: "image.generation",
    measure: images(1),
    usage: { prompt_tokens: 12, completion_tokens: 0 },
  });
  assert.equal(tokens.source, "tokens");
  assert.equal(tokens.listed, null);
  assert.equal(tokens.purchase, null);
  const none = await mediaCharge({
    deployment: deployment("local-diffusion", "openai_compat"),
    alias: "local-diffusion",
    operation: "image.generation",
    measure: images(1),
    usage: {},
  });
  assert.equal(none.source, "none");
  assert.equal(none.listed, null);
  assert.deepEqual(none.lines, [{ unit: "image", quantity: 1, price: 0, cost: 0 }]);
});

test("token-priced image models bill reported tokens at the reference token rates", async () => {
  const answer = {
    data: [{ b64_json: "a" }],
    usage: { input_tokens: 50, output_tokens: 4160, input_tokens_details: { text_tokens: 40, image_tokens: 10 } },
  };
  const charge = await mediaCharge({
    deployment: deployment("gpt-image-1"),
    alias: "gpt-image-1",
    operation: "image.edit",
    measure: measureImages("image.edit", {}, answer),
    usage: { prompt_tokens: 50, completion_tokens: 4160 },
  });
  assert.equal(charge.source, "reference");
  assert.equal(charge.estimated, false);
  assert.equal(charge.listed, 0.1667);
  assert.deepEqual(
    charge.lines.map((line) => [line.unit, line.quantity, line.cost]),
    [
      ["image", 1, 0],
      ["input_token", 40, 0.0002],
      ["input_token", 10, 0.0001],
      ["output_token", 4160, 0.1664],
    ],
  );
});

test("a token-priced image answer without usage is estimated from the documented output tokens", async () => {
  const charge = await mediaCharge({
    deployment: deployment("gpt-image-1"),
    alias: "gpt-image-1",
    operation: "image.generation",
    measure: measureImages("image.generation", { size: "1024x1024", quality: "low" }, { data: [{}, {}] }),
    usage: {},
  });
  assert.equal(charge.source, "reference");
  assert.equal(charge.estimated, true);
  assert.equal(charge.listed, 0.02176);
});

test("token transcription models are estimated only when the per-second fallback rate priced the request", async () => {
  const charged = (answer: unknown) =>
    mediaCharge({
      deployment: deployment("gpt-4o-transcribe"),
      alias: "gpt-4o-transcribe",
      operation: "audio.transcription",
      measure: measureTranscription("audio.transcription", {}, answer),
      usage: {},
    });
  const reported = await charged({
    text: "hello",
    usage: { type: "tokens", input_tokens: 110, input_token_details: { audio_tokens: 100, text_tokens: 10 }, output_tokens: 20 },
  });
  assert.equal(reported.source, "reference");
  assert.equal(reported.estimated, false);
  assert.equal(reported.listed, 0.000825);
  assert.deepEqual(
    reported.lines.map((line) => line.unit),
    ["input_token", "input_token", "output_token"],
  );

  const timed = await charged({ text: "hello", duration: 30 });
  assert.equal(timed.source, "reference");
  assert.equal(timed.estimated, true);
  assert.equal(timed.listed, 0.003);
  assert.deepEqual(timed.lines, [{ unit: "second", quantity: 30, price: 0.0001, cost: 0.003 }]);

  const exact = await mediaCharge({
    deployment: deployment("whisper-1"),
    alias: "whisper-1",
    operation: "audio.transcription",
    measure: measureTranscription("audio.transcription", {}, { text: "hello", duration: 30 }),
    usage: {},
  });
  assert.equal(exact.estimated, false);
});

test("a failing price store read never blocks booking: stale rates are kept", async () => {
  storedPrices([{ alias: "imagen", rates: [{ unit: "image", price: 0.05 }] }]);
  assert.deepEqual(await operatorRates("imagen"), [{ unit: "image", price: 0.05 }]);
  forgetMediaPrices();
  recordedDb.reset({
    MediaPrice: {
      all: () => {
        throw new Error("database unavailable");
      },
    },
  });
  const stale = await mediaCharge({
    deployment: deployment("imagen-4.0-generate-001", "vertex"),
    alias: "imagen",
    operation: "image.generation",
    measure: images(1),
    usage: {},
  });
  assert.equal(stale.source, "operator");
  assert.equal(stale.listed, 0.05);
});

test("planned image units use the request, the registry defaults, and the documented token counts", () => {
  const dalle = mediaSpecFor(["dall-e-3"]);
  assert.deepEqual(plannedImages("image.generation", { n: 2, prompt: "abcdefgh" }, dalle).quantities, [
    { unit: "image", quantity: 2, match: { size: "1024x1024", quality: "standard" } },
    { unit: "input_token", quantity: 2, match: { token: "text" } },
  ]);
  const gpt = mediaSpecFor(["gpt-image-1"]);
  const planned = plannedImages("image.generation", { n: 1, size: "1536x1024", quality: "medium" }, gpt);
  assert.deepEqual(planned.quantities.at(-1), { unit: "output_token", quantity: 1584, match: { token: "image" } });
});

test("the media estimate uses operator rates, then reference rates, then the token estimate", async () => {
  const at = new Date();
  const imagen = deployment("imagen-4.0-generate-001", "vertex");
  const body = { model: "imagen", prompt: "a cat", n: 3 };
  const plan = { operation: "image.generation" as const };
  assert.equal(estimateMediaCost(imagen, group("imagen", [imagen]), body, plan, at, "", null), 0.12);
  assert.equal(estimateMediaCost(imagen, group("imagen", [imagen]), body, plan, at, "", [{ unit: "image", price: 0.5 }]), 1.5);
  const gpt = deployment("gpt-image-1");
  const tokenBody = { model: "gpt-image-1", prompt: "abcd", n: 2, size: "1024x1024", quality: "low" };
  assert.equal(estimateMediaCost(gpt, group("gpt-image-1", [gpt]), tokenBody, plan, at, "", null), 0.021765);
  const local = { ...deployment("local-diffusion", "openai_compat"), cost_input_per_1k: 1 };
  const localGroup = group("local", [local]);
  assert.equal(
    estimateMediaCost(local, localGroup, body, plan, at, "", null),
    estimateCost(local, localGroup, body, requestTokens(body), at, ""),
  );
});

test("cost caps price media requests from planned units, multipart fields included", async () => {
  await operatorRates("imagen");
  const imagen = deployment("imagen-4.0-generate-001", "vertex");
  const traced = principal("/api/v1/images/generations");
  capRequestCost(traced, { cap: null, ceilings: [] }, 1);
  const filter = costFilter(traced, { model: "imagen", n: 4 });
  assert.equal(filter?.estimate(imagen, group("imagen", [imagen])), 0.16);
  assert.equal(filter?.hold, null);

  const form = new FormData();
  form.set("model", "imagen");
  form.set("n", "2");
  const multipart = costFilter(traced, null, form);
  assert.equal(multipart?.estimate(imagen, group("imagen", [imagen])), 0.08);

  const chat = principal("/api/v1/chat/completions");
  capRequestCost(chat, { cap: null, ceilings: [] }, 1);
  assert.equal(costFilter(chat, null, form), undefined);

  storedPrices([{ alias: "imagen", rates: [{ unit: "image", price: 0.5 }] }]);
  await operatorRates("imagen");
  assert.deepEqual(cachedOperatorRates("imagen"), [{ unit: "image", price: 0.5 }]);
  assert.equal(costFilter(traced, { model: "imagen", n: 1 })?.estimate(imagen, group("imagen", [imagen])), 0.5);
});

function holdPlan(endpoint: string, body: Record<string, unknown>, limit: number, form?: FormData): HoldPlan {
  const traced = principal(endpoint);
  capRequestCost(traced, { cap: null, ceilings: [{ kind: "key", id: "key-1", limit }] }, null);
  const plan = costFilter(traced, body, form)?.hold;
  assert.ok(plan?.media);
  return plan;
}

function heldAmounts(): number[] {
  return recordedDb
    .called("BudgetHold", "createAndCount")
    .flatMap((call) => (call.data as { amount: string }[]).map((row) => Math.round(Number(row.amount) * 1e9) / 1e9));
}

test("budget holds reserve the planned media cost with markup and refuse what the budget cannot pay", async () => {
  recordedDb.reset({
    VirtualKey: { first: () => ({ spend: "0" }) },
    PriceMarkup: { all: () => [{ id: "m1", orgId: null, teamId: null, projectId: null, model: "", percent: "10" }] },
  });
  forgetMediaPrices();
  const imagen = deployment("imagen-4.0-generate-001", "vertex");
  const plan = holdPlan("/api/v1/images/generations", { model: "imagen", n: 2 }, 5);
  await holdRequestBudget(plan, imagen, group("imagen", [imagen]));
  assert.deepEqual(heldAmounts(), [0.088]);
  assert.equal(plan.holds.length, 1);

  const tight = holdPlan("/api/v1/images/generations", { model: "imagen", n: 2 }, 0.05);
  await assert.rejects(holdRequestBudget(tight, imagen, group("imagen", [imagen])), (err: unknown) => {
    return err instanceof GateError && err.code === "budget_exceeded";
  });
});

test("transcription holds are sized from the upload and never refuse a partly covered request", async () => {
  storedPrices([{ alias: "whisper-local", rates: [{ unit: "second", price: 0.01 }] }]);
  recordedDb.handlers.VirtualKey = { first: () => ({ spend: "0" }) };
  const local = deployment("whisper-local", "openai_compat");
  const form = new FormData();
  form.set("model", "whisper-local");
  form.set("file", new Blob([new Uint8Array(32_000)]), "a.wav");
  const plan = holdPlan("/api/v1/audio/transcriptions", { model: "whisper-local" }, 0.015, form);
  await holdRequestBudget(plan, local, group("whisper-local", [local]));
  assert.deepEqual(heldAmounts(), [0.015]);
});

test("a media price store failure during hold sizing falls back to reference rates", async () => {
  recordedDb.reset({
    VirtualKey: { first: () => ({ spend: "0" }) },
    MediaPrice: {
      all: () => {
        throw new Error("database unavailable");
      },
    },
  });
  forgetMediaPrices();
  const imagen = deployment("imagen-4.0-generate-001", "vertex");
  const plan = holdPlan("/api/v1/images/generations", { model: "imagen", n: 1 }, 5);
  await holdRequestBudget(plan, imagen, group("imagen", [imagen]));
  assert.deepEqual(heldAmounts(), [0.04]);
});

test("token-only requests keep the untouched cost path", () => {
  const dep: ResolvedDeployment = { ...deployment("gpt-4o"), cost_input_per_1k: 1, cost_output_per_1k: 2 };
  const traced = principal("/api/v1/chat/completions");
  capRequestCost(traced, { cap: null, ceilings: [] }, 1);
  const body = { model: "gpt-4o", messages: [{ role: "user", content: "hello" }], max_tokens: 10 };
  const resolved = group("gpt-4o", [dep]);
  const expected = estimateCost(dep, resolved, body, requestTokens(body), new Date(), "/api/v1/chat/completions");
  assert.equal(costFilter(traced, body)?.estimate(dep, resolved), expected);
});
