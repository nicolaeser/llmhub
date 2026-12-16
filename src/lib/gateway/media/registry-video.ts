import type { MediaCapabilities, MediaModelSpec, MediaRate } from "@/types/media";

const CHECKED = "2026-12";
const SORA_DURATIONS = [4, 8, 12];
const SORA_SIZES = ["720x1280", "1280x720"];
const SORA_PRO_SIZES = [...SORA_SIZES, "1024x1792", "1792x1024", "1080x1920", "1920x1080"];
const VEO_DURATIONS = [4, 6, 8];
const HD_SIZES = ["1280x720", "720x1280"];
const FULL_HD_SIZES = ["1920x1080", "1080x1920"];
const UHD_SIZES = ["3840x2160", "2160x3840"];

function videoCapabilities(change: Partial<MediaCapabilities>): MediaCapabilities {
  return {
    inputs: ["text", "image"],
    outputs: ["video"],
    sizes: [],
    qualities: [],
    formats: ["mp4"],
    voices: [],
    durations: [],
    resolutions: [],
    maxImages: null,
    maxInputCharacters: null,
    streaming: false,
    ...change,
  };
}

function perSecondBySize(prices: [sizes: string[], price: number][]): MediaRate[] {
  return prices.flatMap(([sizes, price]) => sizes.map((size) => ({ unit: "second" as const, price, match: { size } })));
}

function perSecondByResolution(prices: [resolution: string, price: number][]): MediaRate[] {
  return prices.map(([resolution, price]) => ({ unit: "second" as const, price, match: { resolution } }));
}

function veo(version: string, tier: "" | "fast" | "lite"): RegExp {
  const suffix = tier ? `-${tier}` : "(?!-fast|-lite)";
  return new RegExp(`(?:^|/)(?:models/)?veo-${version}${suffix}(?:-|$)`);
}

export const VIDEO_MODELS: MediaModelSpec[] = [
  {
    id: "openai/sora-2-pro",
    pattern: /(?:^|\/)sora-2-pro(?:-\d{4}-\d{2}-\d{2})?$/,
    modality: "video",
    operations: ["video.generation", "video.remix"],
    capabilities: videoCapabilities({ sizes: SORA_PRO_SIZES, durations: SORA_DURATIONS, resolutions: ["720p", "1080p"] }),
    rates: perSecondBySize([
      [SORA_SIZES, 0.3],
      [["1024x1792", "1792x1024"], 0.5],
      [["1080x1920", "1920x1080"], 0.7],
    ]),
    asOf: CHECKED,
    defaults: { size: "720x1280", resolution: "720p", seconds: 4 },
  },
  {
    id: "openai/sora-2",
    pattern: /(?:^|\/)sora-2(?:-\d{4}-\d{2}-\d{2})?$/,
    modality: "video",
    operations: ["video.generation", "video.remix"],
    capabilities: videoCapabilities({ sizes: SORA_SIZES, durations: SORA_DURATIONS, resolutions: ["720p"] }),
    rates: perSecondBySize([[SORA_SIZES, 0.1]]),
    asOf: CHECKED,
    defaults: { size: "720x1280", resolution: "720p", seconds: 4 },
  },
  {
    id: "google/veo-3.1-fast",
    pattern: veo("3\\.1", "fast"),
    modality: "video",
    operations: ["video.generation"],
    capabilities: videoCapabilities({
      sizes: [...HD_SIZES, ...FULL_HD_SIZES, ...UHD_SIZES],
      durations: VEO_DURATIONS,
      resolutions: ["720p", "1080p", "4k"],
    }),
    rates: perSecondByResolution([
      ["720p", 0.1],
      ["1080p", 0.12],
      ["4k", 0.3],
    ]),
    asOf: CHECKED,
    defaults: { size: "1280x720", resolution: "720p", seconds: 8 },
  },
  {
    id: "google/veo-3.1-lite",
    pattern: veo("3\\.1", "lite"),
    modality: "video",
    operations: ["video.generation"],
    capabilities: videoCapabilities({ sizes: [...HD_SIZES, ...FULL_HD_SIZES], durations: VEO_DURATIONS, resolutions: ["720p", "1080p"] }),
    rates: perSecondByResolution([
      ["720p", 0.05],
      ["1080p", 0.08],
    ]),
    asOf: CHECKED,
    defaults: { size: "1280x720", resolution: "720p", seconds: 8 },
  },
  {
    id: "google/veo-3.1",
    pattern: veo("3\\.1", ""),
    modality: "video",
    operations: ["video.generation"],
    capabilities: videoCapabilities({
      sizes: [...HD_SIZES, ...FULL_HD_SIZES, ...UHD_SIZES],
      durations: VEO_DURATIONS,
      resolutions: ["720p", "1080p", "4k"],
    }),
    rates: perSecondByResolution([
      ["720p", 0.4],
      ["1080p", 0.4],
      ["4k", 0.6],
    ]),
    asOf: CHECKED,
    defaults: { size: "1280x720", resolution: "720p", seconds: 8 },
  },
  {
    id: "google/veo-3-fast",
    pattern: veo("3(?:\\.0)?", "fast"),
    modality: "video",
    operations: ["video.generation"],
    capabilities: videoCapabilities({ sizes: [...HD_SIZES, ...FULL_HD_SIZES], durations: VEO_DURATIONS, resolutions: ["720p", "1080p"] }),
    rates: perSecondByResolution([
      ["720p", 0.1],
      ["1080p", 0.12],
    ]),
    asOf: CHECKED,
    defaults: { size: "1280x720", resolution: "720p", seconds: 8 },
  },
  {
    id: "google/veo-3",
    pattern: veo("3(?:\\.0)?", ""),
    modality: "video",
    operations: ["video.generation"],
    capabilities: videoCapabilities({ sizes: [...HD_SIZES, ...FULL_HD_SIZES], durations: VEO_DURATIONS, resolutions: ["720p", "1080p"] }),
    rates: perSecondByResolution([
      ["720p", 0.4],
      ["1080p", 0.4],
    ]),
    asOf: CHECKED,
    defaults: { size: "1280x720", resolution: "720p", seconds: 8 },
  },
  {
    id: "google/veo-2",
    pattern: veo("2(?:\\.0)?", ""),
    modality: "video",
    operations: ["video.generation"],
    capabilities: videoCapabilities({ sizes: HD_SIZES, durations: [5, 6, 7, 8], resolutions: ["720p"] }),
    rates: [],
    asOf: "",
    defaults: { size: "1280x720", resolution: "720p", seconds: 8 },
  },
];
