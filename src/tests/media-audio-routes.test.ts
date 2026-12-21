import { API_KEY, gateway, gatewayRequest, groupRow, resetGateway, type UpstreamCall } from "./support/gateway-harness";
import { recordedDb } from "./support/recorded-db";
import assert from "node:assert/strict";
import { test } from "bun:test";
import type { JsonMap } from "@/types/gateway";

const AUDIO = new Uint8Array([73, 68, 51, 4, 0, 0, 1, 2, 3, 4]);

function setup(reply: (call: UpstreamCall) => Response | Promise<Response>) {
  resetGateway();
  for (const model of ["tts-1", "gpt-4o-mini-tts", "whisper-1", "gpt-4o-transcribe"]) gateway.groups.set(model, groupRow(model));
  gateway.reply = reply;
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

function audioStream(chunks: Uint8Array[], hold?: Promise<void>): Response {
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index === 1 && hold) await hold;
      const chunk = chunks[index++];
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
  });
  return new Response(body, { headers: { "content-type": "audio/mpeg" } });
}

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  data.set("file", new Blob([new Uint8Array([82, 73, 70, 70])], { type: "audio/wav" }), "hello.wav");
  return data;
}

function multipart(path: string, data: FormData): Request {
  return new Request(`http://hub.local${path}`, { method: "POST", headers: { authorization: `Bearer ${API_KEY}` }, body: data });
}

test("speech streams the audio to the caller and books the input characters at the reference rate", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  setup(() => audioStream([AUDIO.slice(0, 4), AUDIO.slice(4)], held));
  const { POST } = await import("@/app/api/v1/audio/speech/route");
  const res = await POST(gatewayRequest("/api/v1/audio/speech", { model: "tts-1", input: "Grüße 👋", voice: "alloy" }));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "audio/mpeg");
  const reader = res.body!.getReader();
  const first = await reader.read();
  assert.deepEqual([...first.value!], [...AUDIO.slice(0, 4)]);
  assert.equal(recordedDb.called("RequestLog", "create").length, 0);
  release();
  const rest: number[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    rest.push(...value);
  }
  assert.deepEqual(rest, [...AUDIO.slice(4)]);
  const [log] = await bookedLogs();
  assert.equal(log?.status, 200);
  assert.equal(log?.outcome, "ok");
  assert.equal(log?.endpoint, "/api/v1/audio/speech");
  const media = mediaOf(log);
  assert.equal(media.operation, "audio.speech");
  assert.equal(media.source, "reference");
  assert.deepEqual(media.lines, [{ unit: "character", quantity: 7, price: 0.000015, cost: 0.000105 }]);
  assert.equal(Number(log?.cost), 0.000105);
  const [call] = gateway.upstream;
  assert.equal(call?.headers.accept, "*/*");
  assert.deepEqual([call?.body?.model, call?.body?.input, call?.body?.voice], ["tts-1", "Grüße 👋", "alloy"]);
});

test("a caller that hangs up during the speech stream is booked as cancelled with the full input", async () => {
  const held = new Promise<void>(() => {});
  setup(() => audioStream([AUDIO.slice(0, 4), AUDIO.slice(4)], held));
  const { POST } = await import("@/app/api/v1/audio/speech/route");
  const res = await POST(gatewayRequest("/api/v1/audio/speech", { model: "tts-1", input: "Hello", voice: "alloy" }));
  const reader = res.body!.getReader();
  await reader.read();
  await reader.cancel();
  const [log] = await bookedLogs();
  assert.equal(log?.status, 499);
  assert.equal(log?.outcome, "cancelled");
  assert.deepEqual(mediaOf(log).lines, [{ unit: "character", quantity: 5, price: 0.000015, cost: 0.000075 }]);
});

test("speech with stream_format sse relays the events and books the reported tokens", async () => {
  const events = [
    `data: ${JSON.stringify({ type: "speech.audio.delta", audio: "SUQz" })}\n\n`,
    `data: ${JSON.stringify({ type: "speech.audio.done", usage: { input_tokens: 5, output_tokens: 40, total_tokens: 45 } })}\n\n`,
  ].join("");
  setup(() => new Response(events, { headers: { "content-type": "text/event-stream" } }));
  const { POST } = await import("@/app/api/v1/audio/speech/route");
  const res = await POST(
    gatewayRequest("/api/v1/audio/speech", { model: "gpt-4o-mini-tts", input: "Hi", voice: "alloy", stream_format: "sse" }),
  );
  assert.match(res.headers.get("content-type") ?? "", /^text\/event-stream/);
  const text = await res.text();
  assert.match(text, /speech\.audio\.delta/);
  assert.match(text, /speech\.audio\.done/);
  const [log] = await bookedLogs();
  assert.equal(log?.promptTokens, 5);
  assert.equal(log?.completionTokens, 40);
  const media = mediaOf(log);
  assert.equal(media.source, "reference");
  assert.deepEqual(media.lines, [
    { unit: "input_token", quantity: 5, price: 6e-7, cost: 0.000003, match: { token: "text" } },
    { unit: "output_token", quantity: 40, price: 0.000012, cost: 0.00048, match: { token: "audio" } },
  ]);
  const [call] = gateway.upstream;
  assert.equal(call?.headers.accept, "text/event-stream");
  assert.equal(call?.body?.stream_format, "sse");
  assert.equal("stream" in (call?.body ?? {}), false);
});

test("a speech upstream error passes through and is booked as an error without media pricing", async () => {
  setup(() => Response.json({ error: { message: "voice not found", type: "invalid_request_error", param: "voice" } }, { status: 400 }));
  const { POST } = await import("@/app/api/v1/audio/speech/route");
  const res = await POST(gatewayRequest("/api/v1/audio/speech", { model: "tts-1", input: "Hi", voice: "nobody" }));
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: { message: string } };
  assert.equal(body.error.message, "voice not found");
  const [log] = await bookedLogs();
  assert.equal(log?.status, 400);
  assert.equal(log?.outcome, "error");
  assert.equal(log?.media, undefined);
});

test("transcriptions book the seconds of the duration usage", async () => {
  setup(() => Response.json({ text: "hello", usage: { type: "duration", seconds: 9 } }));
  const { POST } = await import("@/app/api/v1/audio/transcriptions/route");
  const res = await POST(multipart("/api/v1/audio/transcriptions", form({ model: "whisper-1" })));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { text: "hello", usage: { type: "duration", seconds: 9 } });
  const [log] = await bookedLogs();
  const media = mediaOf(log);
  assert.equal(media.operation, "audio.transcription");
  assert.deepEqual(media.lines, [{ unit: "second", quantity: 9, price: 0.0001, cost: 0.0009 }]);
  assert.equal(media.estimated, false);
});

test("subtitle transcriptions book up to the last cue and token transcriptions book their tokens", async () => {
  setup(() => new Response("1\n00:00:00,000 --> 00:00:12,500\nhello\n", { headers: { "content-type": "text/plain" } }));
  const { POST } = await import("@/app/api/v1/audio/transcriptions/route");
  const srt = await POST(multipart("/api/v1/audio/transcriptions", form({ model: "whisper-1", response_format: "srt" })));
  assert.match(await srt.text(), /hello/);
  const [subtitles] = await bookedLogs();
  assert.deepEqual(mediaOf(subtitles).lines, [{ unit: "second", quantity: 12.5, price: 0.0001, cost: 0.00125 }]);

  setup(() =>
    Response.json({
      text: "hello",
      usage: { type: "tokens", input_tokens: 110, input_token_details: { audio_tokens: 100, text_tokens: 10 }, output_tokens: 20 },
    }),
  );
  await POST(multipart("/api/v1/audio/transcriptions", form({ model: "gpt-4o-transcribe" })));
  const [tokens] = await bookedLogs();
  assert.equal(mediaOf(tokens).estimated, false);
  assert.equal(tokens?.promptTokens, 110);
  assert.equal(tokens?.completionTokens, 20);
  assert.deepEqual(
    (mediaOf(tokens).lines as JsonMap[]).map((line) => [line.unit, line.quantity, line.price]),
    [
      ["input_token", 100, 0.000006],
      ["input_token", 10, 0.0000025],
      ["output_token", 20, 0.00001],
    ],
  );
});

test("token transcription models without reported tokens book the per-second fallback as estimated", async () => {
  setup(() => Response.json({ text: "hello", duration: 20 }));
  const { POST } = await import("@/app/api/v1/audio/transcriptions/route");
  const res = await POST(multipart("/api/v1/audio/transcriptions", form({ model: "gpt-4o-transcribe" })));
  assert.equal(res.status, 200);
  const [log] = await bookedLogs();
  const media = mediaOf(log);
  assert.equal(media.source, "reference");
  assert.equal(media.estimated, true);
  assert.deepEqual(media.lines, [{ unit: "second", quantity: 20, price: 0.0001, cost: 0.002 }]);
});

test("streamed transcriptions book the usage of the final event", async () => {
  const events = [
    `data: ${JSON.stringify({ type: "transcript.text.delta", delta: "hel" })}\n\n`,
    `data: ${JSON.stringify({ type: "transcript.text.delta", delta: "lo" })}\n\n`,
    `data: ${JSON.stringify({ type: "transcript.text.done", text: "hello", usage: { type: "tokens", input_tokens: 50, output_tokens: 5 } })}\n\n`,
  ].join("");
  setup(() => new Response(events, { headers: { "content-type": "text/event-stream" } }));
  const { POST } = await import("@/app/api/v1/audio/transcriptions/route");
  const res = await POST(multipart("/api/v1/audio/transcriptions", form({ model: "gpt-4o-transcribe", stream: "true" })));
  assert.match(await res.text(), /transcript\.text\.done/);
  const [log] = await bookedLogs();
  assert.deepEqual(
    (mediaOf(log).lines as JsonMap[]).map((line) => [line.unit, line.quantity]),
    [
      ["input_token", 50],
      ["output_token", 5],
    ],
  );
});

test("translations are booked as their own operation and estimate seconds of a plain text answer", async () => {
  setup(() => new Response("a".repeat(45), { headers: { "content-type": "text/plain" } }));
  const { POST } = await import("@/app/api/v1/audio/translations/route");
  const res = await POST(multipart("/api/v1/audio/translations", form({ model: "whisper-1", response_format: "text" })));
  assert.equal(res.status, 200);
  const [log] = await bookedLogs();
  const media = mediaOf(log);
  assert.equal(media.operation, "audio.translation");
  assert.equal(media.estimated, true);
  assert.deepEqual(media.lines, [{ unit: "second", quantity: 3, price: 0.0001, cost: 0.0003 }]);
});
