import { asNumber, asRecord, asString } from "@/lib/gateway/core";
import { tokenCount, tokensForLength } from "@/lib/gateway/billing/tokens";
import type { JsonMap } from "@/types/gateway";
import type { MediaMeasure, MediaModelSpec, MediaOperation, MediaQuantity, MediaRateMatch } from "@/types/media";

const SQUARE_PIXELS = 1024 * 1024;
const ESTIMATE_QUALITY = "high";

const IMAGE_OUTPUT_TOKENS: { pattern: RegExp; square: Record<string, number>; wide: Record<string, number> }[] = [
  {
    pattern: /^openai\/gpt-image-1/,
    square: { low: 272, medium: 1056, high: 4160 },
    wide: { low: 408, medium: 1584, high: 6240 },
  },
  {
    pattern: /^openai\/gpt-image-2/,
    square: { low: 200, medium: 1767, high: 7034 },
    wide: { low: 167, medium: 1367, high: 5500 },
  },
];

function cleanValue(value: unknown): string {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return text && text.length <= 40 ? text : "";
}

export function requestedImages(body: JsonMap): number {
  const n = Math.floor(asNumber(body.n, 1));
  return n >= 1 ? n : 1;
}

function imageMatch(body: JsonMap, answer: JsonMap | null): MediaRateMatch {
  const size = cleanValue(answer?.size) || cleanValue(body.size);
  const quality = cleanValue(answer?.quality) || cleanValue(body.quality);
  return { ...(size ? { size } : {}), ...(quality ? { quality } : {}) };
}

function tokenQuantities(usage: JsonMap | null): MediaQuantity[] {
  if (!usage) return [];
  const input = tokenCount(usage.input_tokens ?? usage.prompt_tokens);
  const output = tokenCount(usage.output_tokens ?? usage.completion_tokens);
  const inputDetails = asRecord(usage.input_tokens_details);
  const outputDetails = asRecord(usage.output_tokens_details);
  const textIn = tokenCount(inputDetails?.text_tokens);
  const imageIn = tokenCount(inputDetails?.image_tokens);
  const split = inputDetails && (textIn || imageIn);
  const textOut = tokenCount(outputDetails?.text_tokens);
  const imageOut = outputDetails && (textOut || tokenCount(outputDetails.image_tokens)) ? tokenCount(outputDetails.image_tokens) : output;
  const quantities: MediaQuantity[] = [
    { unit: "input_token", quantity: split ? textIn : input, match: { token: "text" } },
    { unit: "input_token", quantity: split ? imageIn : 0, match: { token: "image" } },
    { unit: "output_token", quantity: textOut, match: { token: "text" } },
    { unit: "output_token", quantity: imageOut, match: { token: "image" } },
  ];
  return quantities.filter((quantity) => quantity.quantity > 0);
}

export function measureImages(operation: MediaOperation, body: JsonMap, json: unknown): MediaMeasure {
  const answer = asRecord(json);
  const data = Array.isArray(answer?.data) ? answer.data : null;
  const count = data ? data.length : requestedImages(body);
  const tokens = tokenQuantities(asRecord(answer?.usage));
  const quantities: MediaQuantity[] = [
    ...(count > 0 ? [{ unit: "image" as const, quantity: count, match: imageMatch(body, answer) }] : []),
    ...tokens,
  ];
  return { operation, quantities, ...(data ? {} : { estimated: true }) };
}

function pixelsOf(size: string): number {
  const match = /^(\d+)x(\d+)$/.exec(size);
  return match ? Number(match[1]) * Number(match[2]) : 0;
}

export function imageOutputTokens(spec: MediaModelSpec, match: MediaRateMatch): number {
  const table = IMAGE_OUTPUT_TOKENS.find((entry) => entry.pattern.test(spec.id));
  if (!table) return 0;
  const quality = match.quality && match.quality in table.square ? match.quality : ESTIMATE_QUALITY;
  const size = match.size ?? "";
  const pixels = pixelsOf(size);
  if (!pixels || size === "1024x1024") return table.square[quality]!;
  if (size === "1536x1024" || size === "1024x1536") return table.wide[quality]!;
  return Math.ceil(table.square[quality]! * (pixels / SQUARE_PIXELS));
}

function tokenPriced(spec: MediaModelSpec): boolean {
  return spec.rates.some((rate) => rate.unit === "output_token" && rate.match?.token === "image");
}

export function withImageTokenEstimate(measure: MediaMeasure, spec: MediaModelSpec | null): MediaMeasure {
  if (!spec || !tokenPriced(spec)) return measure;
  if (measure.quantities.some((quantity) => quantity.unit === "output_token")) return measure;
  const images = measure.quantities.filter((quantity) => quantity.unit === "image");
  const output = images.reduce((sum, quantity) => sum + quantity.quantity * imageOutputTokens(spec, quantity.match ?? {}), 0);
  if (!output) return measure;
  return {
    ...measure,
    quantities: [...measure.quantities, { unit: "output_token", quantity: output, match: { token: "image" } }],
    estimated: true,
  };
}

export function plannedImages(operation: MediaOperation, body: JsonMap, spec: MediaModelSpec | null): MediaMeasure {
  const size = cleanValue(body.size) || spec?.defaults.size || "";
  const quality = cleanValue(body.quality) || spec?.defaults.quality || "";
  const match: MediaRateMatch = { ...(size ? { size } : {}), ...(quality ? { quality } : {}) };
  const count = requestedImages(body);
  const prompt = tokensForLength(asString(body.prompt).length);
  const measure: MediaMeasure = {
    operation,
    quantities: [
      { unit: "image", quantity: count, match },
      ...(prompt ? [{ unit: "input_token" as const, quantity: prompt, match: { token: "text" as const } }] : []),
    ],
    estimated: true,
  };
  return withImageTokenEstimate(measure, spec);
}
