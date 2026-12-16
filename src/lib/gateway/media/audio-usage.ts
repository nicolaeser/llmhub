import type { JsonMap } from "@/types/gateway";
import type { MediaMeasure, MediaOperation, MediaQuantity } from "@/types/media";

const SPOKEN_CHARACTERS_PER_SECOND = 15;
const CUE_TIME = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s*-->\s*(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/g;

function record(value: unknown): JsonMap | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonMap) : null;
}

function count(value: unknown): number {
  const number = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) && number > 0 ? number : 0;
}

function tokenQuantities(input: number, output: number, inputKind: "text" | "audio", outputKind: "text" | "audio"): MediaQuantity[] {
  return [
    ...(input ? [{ unit: "input_token" as const, quantity: input, match: { token: inputKind } }] : []),
    ...(output ? [{ unit: "output_token" as const, quantity: output, match: { token: outputKind } }] : []),
  ];
}

export function speechCharacters(input: unknown): number {
  return typeof input === "string" ? [...input].length : 0;
}

export function measureSpeech(body: JsonMap, reported?: unknown): MediaMeasure {
  const usage = record(reported);
  const tokens = usage ? tokenQuantities(count(usage.input_tokens), count(usage.output_tokens), "text", "audio") : [];
  if (tokens.length) return { operation: "audio.speech", quantities: tokens };
  return { operation: "audio.speech", quantities: [{ unit: "character", quantity: speechCharacters(body.input) }] };
}

function cueSeconds(hours: string | undefined, minutes: string, seconds: string, fraction: string): number {
  return Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds) + Number(`0.${fraction}`);
}

export function lastCueEnd(text: string): number {
  let end = 0;
  for (const match of text.matchAll(CUE_TIME)) {
    end = Math.max(end, cueSeconds(match[5], match[6]!, match[7]!, match[8]!));
  }
  return end;
}

function transcriptText(answer: unknown): string {
  if (typeof answer === "string") return answer;
  const json = record(answer);
  return typeof json?.text === "string" ? json.text : "";
}

function seconds(operation: MediaOperation, quantity: number, estimated = false): MediaMeasure {
  return { operation, quantities: [{ unit: "second", quantity }], ...(estimated ? { estimated: true } : {}) };
}

function usageMeasure(operation: MediaOperation, usage: JsonMap): MediaMeasure | null {
  if (usage.type === "duration") {
    const duration = count(usage.seconds ?? usage.duration);
    return duration ? seconds(operation, duration) : null;
  }
  if (usage.type !== "tokens" && usage.input_tokens === undefined) return null;
  const details = record(usage.input_token_details);
  const input = count(usage.input_tokens);
  const audio = details ? count(details.audio_tokens) : input;
  const text = details ? count(details.text_tokens) : 0;
  const quantities = [
    ...tokenQuantities(audio, 0, "audio", "text"),
    ...tokenQuantities(text, count(usage.output_tokens), "text", "text"),
  ];
  return quantities.length ? { operation, quantities } : null;
}

export function measureTranscription(operation: MediaOperation, body: JsonMap, answer: unknown): MediaMeasure {
  const json = record(answer);
  const usage = record(json?.usage);
  const reported = usage ? usageMeasure(operation, usage) : null;
  if (reported) return reported;
  const duration = count(json?.duration);
  if (duration) return seconds(operation, duration);
  const text = transcriptText(answer);
  const cues = lastCueEnd(text);
  if (cues) return seconds(operation, cues);
  return seconds(operation, Math.ceil([...text.trim()].length / SPOKEN_CHARACTERS_PER_SECOND), true);
}
