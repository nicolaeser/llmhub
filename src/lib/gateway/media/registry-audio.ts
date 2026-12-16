import type { MediaCapabilities, MediaModelSpec } from "@/types/media";

const CHECKED = "2026-12";
const PER_MILLION = 1_000_000;
const PER_MINUTE = 60;
const SPEECH_FORMATS = ["mp3", "opus", "aac", "flac", "wav", "pcm"];
const CLASSIC_VOICES = ["alloy", "ash", "coral", "echo", "fable", "onyx", "nova", "sage", "shimmer"];
const STEERABLE_VOICES = [...CLASSIC_VOICES, "ballad", "verse", "marin", "cedar"];
const WHISPER_FORMATS = ["json", "text", "srt", "verbose_json", "vtt"];
const TOKEN_TRANSCRIPT_FORMATS = ["json", "text"];

function openaiModel(name: string): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|/)${escaped}(?:-\\d{4}(?:-\\d{2}-\\d{2})?|-latest)?$`);
}

function capabilities(change: Partial<MediaCapabilities>): MediaCapabilities {
  return {
    inputs: [],
    outputs: [],
    sizes: [],
    qualities: [],
    formats: [],
    voices: [],
    durations: [],
    resolutions: [],
    maxImages: null,
    maxInputCharacters: null,
    streaming: false,
    ...change,
  };
}

const speech = (voices: string[], streaming: boolean) =>
  capabilities({ inputs: ["text"], outputs: ["audio"], formats: SPEECH_FORMATS, voices, maxInputCharacters: 4096, streaming });

const transcript = (formats: string[], streaming: boolean) =>
  capabilities({ inputs: ["audio"], outputs: ["text"], formats, streaming });

export const AUDIO_MODELS: MediaModelSpec[] = [
  {
    id: "openai/gpt-4o-mini-tts",
    pattern: openaiModel("gpt-4o-mini-tts"),
    modality: "audio",
    operations: ["audio.speech"],
    capabilities: speech(STEERABLE_VOICES, true),
    rates: [
      { unit: "input_token", price: 0.6 / PER_MILLION, match: { token: "text" } },
      { unit: "output_token", price: 12 / PER_MILLION, match: { token: "audio" } },
    ],
    asOf: CHECKED,
    defaults: {},
  },
  {
    id: "openai/tts-1-hd",
    pattern: openaiModel("tts-1-hd"),
    modality: "audio",
    operations: ["audio.speech"],
    capabilities: speech(CLASSIC_VOICES, false),
    rates: [{ unit: "character", price: 30 / PER_MILLION }],
    asOf: CHECKED,
    defaults: {},
  },
  {
    id: "openai/tts-1",
    pattern: openaiModel("tts-1"),
    modality: "audio",
    operations: ["audio.speech"],
    capabilities: speech(CLASSIC_VOICES, false),
    rates: [{ unit: "character", price: 15 / PER_MILLION }],
    asOf: CHECKED,
    defaults: {},
  },
  {
    id: "openai/whisper-1",
    pattern: openaiModel("whisper-1"),
    modality: "audio",
    operations: ["audio.transcription", "audio.translation"],
    capabilities: transcript(WHISPER_FORMATS, false),
    rates: [{ unit: "second", price: 0.006 / PER_MINUTE }],
    asOf: CHECKED,
    defaults: {},
  },
  {
    id: "openai/gpt-4o-transcribe-diarize",
    pattern: openaiModel("gpt-4o-transcribe-diarize"),
    modality: "audio",
    operations: ["audio.transcription"],
    capabilities: transcript([...TOKEN_TRANSCRIPT_FORMATS, "diarized_json"], true),
    rates: [
      { unit: "input_token", price: 6 / PER_MILLION, match: { token: "audio" } },
      { unit: "input_token", price: 2.5 / PER_MILLION, match: { token: "text" } },
      { unit: "output_token", price: 10 / PER_MILLION, match: { token: "text" } },
      { unit: "second", price: 0.006 / PER_MINUTE },
    ],
    asOf: CHECKED,
    defaults: {},
    estimated: true,
  },
  {
    id: "openai/gpt-4o-mini-transcribe",
    pattern: openaiModel("gpt-4o-mini-transcribe"),
    modality: "audio",
    operations: ["audio.transcription"],
    capabilities: transcript(TOKEN_TRANSCRIPT_FORMATS, true),
    rates: [
      { unit: "input_token", price: 3 / PER_MILLION, match: { token: "audio" } },
      { unit: "input_token", price: 1.25 / PER_MILLION, match: { token: "text" } },
      { unit: "output_token", price: 5 / PER_MILLION, match: { token: "text" } },
      { unit: "second", price: 0.003 / PER_MINUTE },
    ],
    asOf: CHECKED,
    defaults: {},
    estimated: true,
  },
  {
    id: "openai/gpt-4o-transcribe",
    pattern: openaiModel("gpt-4o-transcribe"),
    modality: "audio",
    operations: ["audio.transcription"],
    capabilities: transcript(TOKEN_TRANSCRIPT_FORMATS, true),
    rates: [
      { unit: "input_token", price: 6 / PER_MILLION, match: { token: "audio" } },
      { unit: "input_token", price: 2.5 / PER_MILLION, match: { token: "text" } },
      { unit: "output_token", price: 10 / PER_MILLION, match: { token: "text" } },
      { unit: "second", price: 0.006 / PER_MINUTE },
    ],
    asOf: CHECKED,
    defaults: {},
    estimated: true,
  },
];
