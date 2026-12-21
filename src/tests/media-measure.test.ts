import assert from "node:assert/strict";
import { test } from "bun:test";
import { lastCueEnd, measureSpeech, measureTranscription } from "@/lib/gateway/media/audio-usage";
import { mediaSpecFor } from "@/lib/gateway/media/media-models";
import { AUDIO_MODELS } from "@/lib/gateway/media/registry-audio";
import { VIDEO_MODELS } from "@/lib/gateway/media/registry-video";
import { measureVideo, resolutionOfSize } from "@/lib/gateway/media/video-usage";
import { mediaRatesSchema } from "@/schemas/media";

const SRT = `1
00:00:00,000 --> 00:00:02,500
Hello there.

2
00:00:02,500 --> 00:01:04,250
General Kenobi.
`;

const VTT = `WEBVTT

00:00.000 --> 00:03.100
One

01:02:03.400 --> 01:02:07.900
Two
`;

test("speech is measured in characters of the input, counted as code points", () => {
  assert.deepEqual(measureSpeech({ input: "Grüße 👋" }), {
    operation: "audio.speech",
    quantities: [{ unit: "character", quantity: 7 }],
  });
  assert.deepEqual(measureSpeech({}).quantities, [{ unit: "character", quantity: 0 }]);
  assert.deepEqual(measureSpeech({ input: 42 }).quantities, [{ unit: "character", quantity: 0 }]);
});

test("speech takes text input and audio output tokens when a stream reported usage", () => {
  assert.deepEqual(measureSpeech({ input: "Hi" }, { input_tokens: 5, output_tokens: 40, total_tokens: 45 }), {
    operation: "audio.speech",
    quantities: [
      { unit: "input_token", quantity: 5, match: { token: "text" } },
      { unit: "output_token", quantity: 40, match: { token: "audio" } },
    ],
  });
  assert.deepEqual(measureSpeech({ input: "Hi" }, { input_tokens: 0, output_tokens: 0 }).quantities, [{ unit: "character", quantity: 2 }]);
  assert.deepEqual(measureSpeech({ input: "Hi" }, "garbage").quantities, [{ unit: "character", quantity: 2 }]);
});

test("transcription prefers the duration usage of the answer", () => {
  assert.deepEqual(measureTranscription("audio.transcription", {}, { text: "x", usage: { type: "duration", seconds: 9 } }), {
    operation: "audio.transcription",
    quantities: [{ unit: "second", quantity: 9 }],
  });
  assert.deepEqual(measureTranscription("audio.translation", {}, { usage: { type: "duration", seconds: "4" } }), {
    operation: "audio.translation",
    quantities: [{ unit: "second", quantity: 4 }],
  });
});

test("transcription splits token usage into audio and text input and text output", () => {
  const usage = {
    type: "tokens",
    input_tokens: 120,
    input_token_details: { text_tokens: 20, audio_tokens: 100 },
    output_tokens: 30,
    total_tokens: 150,
  };
  assert.deepEqual(measureTranscription("audio.transcription", {}, { text: "hello", usage }).quantities, [
    { unit: "input_token", quantity: 100, match: { token: "audio" } },
    { unit: "input_token", quantity: 20, match: { token: "text" } },
    { unit: "output_token", quantity: 30, match: { token: "text" } },
  ]);
  const undetailed = measureTranscription("audio.transcription", {}, { usage: { type: "tokens", input_tokens: 50, output_tokens: 7 } });
  assert.deepEqual(undetailed.quantities, [
    { unit: "input_token", quantity: 50, match: { token: "audio" } },
    { unit: "output_token", quantity: 7, match: { token: "text" } },
  ]);
  assert.equal(undetailed.estimated, undefined);
});

test("transcription falls back to the verbose_json duration, then the last subtitle cue", () => {
  assert.deepEqual(measureTranscription("audio.transcription", {}, { text: "hi", duration: 8.47 }).quantities, [
    { unit: "second", quantity: 8.47 },
  ]);
  assert.equal(lastCueEnd(SRT), 64.25);
  assert.equal(lastCueEnd(VTT), 3727.9);
  assert.deepEqual(measureTranscription("audio.transcription", { response_format: "srt" }, SRT).quantities, [
    { unit: "second", quantity: 64.25 },
  ]);
  assert.deepEqual(measureTranscription("audio.transcription", { response_format: "vtt" }, VTT).quantities, [
    { unit: "second", quantity: 3727.9 },
  ]);
});

test("transcription without any timing estimates seconds from the transcript and says so", () => {
  const text = "a".repeat(31);
  assert.deepEqual(measureTranscription("audio.transcription", {}, text), {
    operation: "audio.transcription",
    quantities: [{ unit: "second", quantity: 3 }],
    estimated: true,
  });
  assert.deepEqual(measureTranscription("audio.transcription", {}, { text: "  " }), {
    operation: "audio.transcription",
    quantities: [{ unit: "second", quantity: 0 }],
    estimated: true,
  });
  assert.equal(measureTranscription("audio.transcription", {}, { text: "abc", usage: { type: "duration" } }).estimated, true);
});

test("video seconds and size come from the answer, then the request, then the registry default", () => {
  const sora = mediaSpecFor(["sora-2"]);
  assert.deepEqual(measureVideo("video.generation", { seconds: "4", size: "720x1280" }, { seconds: "8", size: "1280x720" }, sora), {
    operation: "video.generation",
    quantities: [{ unit: "second", quantity: 8, match: { size: "1280x720", resolution: "720p" } }],
  });
  assert.deepEqual(measureVideo("video.remix", { seconds: 12, size: "1792X1024" }, { status: "queued" }, sora), {
    operation: "video.remix",
    quantities: [{ unit: "second", quantity: 12, match: { size: "1792x1024", resolution: "1024p" } }],
  });
  assert.deepEqual(measureVideo("video.generation", {}, null, sora), {
    operation: "video.generation",
    quantities: [{ unit: "second", quantity: 4, match: { size: "720x1280", resolution: "720p" } }],
    estimated: true,
  });
  assert.deepEqual(measureVideo("video.generation", { duration: 6 }, { resolution: "1080p" }, mediaSpecFor(["veo-3.1-generate-preview"])), {
    operation: "video.generation",
    quantities: [{ unit: "second", quantity: 6, match: { size: "1280x720", resolution: "1080p" } }],
  });
  assert.deepEqual(measureVideo("video.generation", {}, {}, null), {
    operation: "video.generation",
    quantities: [{ unit: "request", quantity: 1 }],
    estimated: true,
  });
  assert.equal(resolutionOfSize("3840x2160"), "4k");
  assert.equal(resolutionOfSize("1080x1920"), "1080p");
  assert.equal(resolutionOfSize("wide"), "");
});

test("the registries match upstream ids with vendor prefixes and dated snapshots, most specific first", () => {
  const idOf = (name: string) => mediaSpecFor([name])?.id ?? null;
  assert.equal(idOf("tts-1"), "openai/tts-1");
  assert.equal(idOf("tts-1-hd"), "openai/tts-1-hd");
  assert.equal(idOf("tts-1-hd-1106"), "openai/tts-1-hd");
  assert.equal(idOf("tts-1-1106"), "openai/tts-1");
  assert.equal(idOf("gpt-4o-mini-tts-2025-12-15"), "openai/gpt-4o-mini-tts");
  assert.equal(idOf("openai/gpt-4o-mini-tts"), "openai/gpt-4o-mini-tts");
  assert.equal(idOf("whisper-1"), "openai/whisper-1");
  assert.equal(idOf("gpt-4o-transcribe"), "openai/gpt-4o-transcribe");
  assert.equal(idOf("gpt-4o-mini-transcribe"), "openai/gpt-4o-mini-transcribe");
  assert.equal(idOf("gpt-4o-transcribe-diarize"), "openai/gpt-4o-transcribe-diarize");
  assert.equal(idOf("sora-2"), "openai/sora-2");
  assert.equal(idOf("sora-2-2025-12-08"), "openai/sora-2");
  assert.equal(idOf("openai/sora-2-pro"), "openai/sora-2-pro");
  assert.equal(idOf("veo-3.1-generate-preview"), "google/veo-3.1");
  assert.equal(idOf("models/veo-3.1-fast-generate-preview"), "google/veo-3.1-fast");
  assert.equal(idOf("veo-3.1-lite-generate-preview"), "google/veo-3.1-lite");
  assert.equal(idOf("google/veo-3.1"), "google/veo-3.1");
  assert.equal(idOf("veo-3.0-generate-001"), "google/veo-3");
  assert.equal(idOf("veo-3.0-fast-generate-001"), "google/veo-3-fast");
  assert.equal(idOf("veo-2.0-generate-001"), "google/veo-2");
  assert.equal(idOf("gpt-4o-mini"), null);
});

test("every registry entry is well formed and its reference rates pass the operator rate schema", () => {
  for (const spec of [...AUDIO_MODELS, ...VIDEO_MODELS]) {
    assert.ok(spec.operations.length > 0, spec.id);
    assert.ok(
      spec.operations.every((operation) => operation.startsWith(`${spec.modality}.`)),
      spec.id,
    );
    assert.equal(spec.asOf === "", spec.rates.length === 0, spec.id);
    if (spec.rates.length) assert.equal(mediaRatesSchema.safeParse(spec.rates).success, true, spec.id);
    if (spec.modality === "video") {
      assert.ok(spec.defaults.seconds && spec.capabilities.durations.length, spec.id);
      assert.ok(spec.capabilities.resolutions.includes(spec.defaults.resolution ?? ""), spec.id);
    }
  }
  const rateOf = (id: string, unit: string) =>
    [...AUDIO_MODELS, ...VIDEO_MODELS].find((spec) => spec.id === id)?.rates.find((rate) => rate.unit === unit);
  assert.equal(rateOf("openai/tts-1", "character")?.price, 0.000015);
  assert.equal(rateOf("openai/tts-1-hd", "character")?.price, 0.00003);
  assert.equal(rateOf("openai/whisper-1", "second")?.price, 0.0001);
});
