import type { MediaCapabilities, MediaModelSpec, MediaRate } from "@/types/media";

const PER_MILLION = 1 / 1_000_000;
const CHECKED = "2026-12";

const GPT_IMAGE_SIZES = ["auto", "1024x1024", "1536x1024", "1024x1536"];
const GPT_IMAGE_2_SIZES = [...GPT_IMAGE_SIZES, "2048x2048", "2048x1152", "3840x2160", "2160x3840"];
const GPT_IMAGE_FORMATS = ["png", "jpeg", "webp"];
const GPT_IMAGE_PROMPT = 32_000;
const OPENAI_MAX_IMAGES = 10;
const IMAGEN_SIZES = ["1024x1024", "1408x768", "768x1408", "1280x896", "896x1280"];
const IMAGEN_MAX_IMAGES = 4;

function capabilities(input: Partial<MediaCapabilities>): MediaCapabilities {
  return {
    inputs: ["text"],
    outputs: ["image"],
    sizes: [],
    qualities: [],
    formats: [],
    voices: [],
    durations: [],
    resolutions: [],
    maxImages: null,
    maxInputCharacters: null,
    streaming: false,
    ...input,
  };
}

function tokenRates(textInput: number, imageInput: number, imageOutput: number): MediaRate[] {
  return [
    { unit: "input_token", price: textInput * PER_MILLION, match: { token: "text" } },
    { unit: "input_token", price: imageInput * PER_MILLION, match: { token: "image" } },
    { unit: "output_token", price: imageOutput * PER_MILLION, match: { token: "image" } },
  ];
}

function perImage(price: number): MediaRate[] {
  return [{ unit: "image", price }];
}

const GPT_IMAGE_2_RATES = tokenRates(5, 8, 30);

export const IMAGE_MODELS: MediaModelSpec[] = [
  {
    id: "openai/gpt-image-2.6",
    pattern: /(?:^|\/)gpt-image-2\.6(?:-(?:sunburst|flare))?(?:-\d{4}-\d{2}-\d{2})?$/,
    modality: "image",
    operations: ["image.generation", "image.edit"],
    capabilities: capabilities({
      inputs: ["text", "image"],
      sizes: GPT_IMAGE_SIZES,
      qualities: ["auto", "low", "medium", "high", "xhigh", "max"],
      formats: [...GPT_IMAGE_FORMATS, "svg", "gif"],
      maxImages: OPENAI_MAX_IMAGES,
      maxInputCharacters: GPT_IMAGE_PROMPT,
      streaming: true,
    }),
    rates: GPT_IMAGE_2_RATES,
    asOf: CHECKED,
    defaults: { size: "auto", quality: "auto" },
  },
  {
    id: "openai/gpt-image-2.5",
    pattern: /(?:^|\/)gpt-image-2\.5(?:-(?:sunburst|flare))?(?:-\d{4}-\d{2}-\d{2})?$/,
    modality: "image",
    operations: ["image.generation", "image.edit"],
    capabilities: capabilities({
      inputs: ["text", "image"],
      sizes: GPT_IMAGE_SIZES,
      qualities: ["auto", "low", "medium", "high", "xhigh", "max"],
      formats: GPT_IMAGE_FORMATS,
      maxImages: OPENAI_MAX_IMAGES,
      maxInputCharacters: GPT_IMAGE_PROMPT,
      streaming: true,
    }),
    rates: GPT_IMAGE_2_RATES,
    asOf: CHECKED,
    defaults: { size: "auto", quality: "auto" },
  },
  {
    id: "openai/gpt-image-2",
    pattern: /(?:^|\/)gpt-image-2(?:-\d{4}-\d{2}-\d{2})?$/,
    modality: "image",
    operations: ["image.generation", "image.edit"],
    capabilities: capabilities({
      inputs: ["text", "image"],
      sizes: GPT_IMAGE_2_SIZES,
      qualities: ["auto", "low", "medium", "high"],
      formats: GPT_IMAGE_FORMATS,
      maxImages: OPENAI_MAX_IMAGES,
      maxInputCharacters: GPT_IMAGE_PROMPT,
      streaming: true,
    }),
    rates: GPT_IMAGE_2_RATES,
    asOf: CHECKED,
    defaults: { size: "auto", quality: "auto" },
  },
  {
    id: "openai/gpt-image-1-mini",
    pattern: /(?:^|\/)gpt-image-1-mini(?:-\d{4}-\d{2}-\d{2})?$/,
    modality: "image",
    operations: ["image.generation", "image.edit"],
    capabilities: capabilities({
      inputs: ["text", "image"],
      sizes: GPT_IMAGE_SIZES,
      qualities: ["auto", "low", "medium", "high"],
      formats: GPT_IMAGE_FORMATS,
      maxImages: OPENAI_MAX_IMAGES,
      maxInputCharacters: GPT_IMAGE_PROMPT,
      streaming: true,
    }),
    rates: [],
    asOf: "",
    defaults: { size: "auto", quality: "auto" },
  },
  {
    id: "openai/gpt-image-1.5",
    pattern: /(?:^|\/)gpt-image-1\.5(?:-\d{4}-\d{2}-\d{2})?$/,
    modality: "image",
    operations: ["image.generation", "image.edit"],
    capabilities: capabilities({
      inputs: ["text", "image"],
      sizes: GPT_IMAGE_SIZES,
      qualities: ["auto", "low", "medium", "high"],
      formats: GPT_IMAGE_FORMATS,
      maxImages: OPENAI_MAX_IMAGES,
      maxInputCharacters: GPT_IMAGE_PROMPT,
      streaming: true,
    }),
    rates: [],
    asOf: "",
    defaults: { size: "auto", quality: "auto" },
  },
  {
    id: "openai/gpt-image-1",
    pattern: /(?:^|\/)gpt-image-1(?:-\d{4}-\d{2}-\d{2})?$/,
    modality: "image",
    operations: ["image.generation", "image.edit"],
    capabilities: capabilities({
      inputs: ["text", "image"],
      sizes: GPT_IMAGE_SIZES,
      qualities: ["auto", "low", "medium", "high"],
      formats: GPT_IMAGE_FORMATS,
      maxImages: OPENAI_MAX_IMAGES,
      maxInputCharacters: GPT_IMAGE_PROMPT,
      streaming: true,
    }),
    rates: tokenRates(5, 10, 40),
    asOf: CHECKED,
    defaults: { size: "auto", quality: "auto" },
  },
  {
    id: "openai/dall-e-3",
    pattern: /(?:^|\/)dall-e-3$/,
    modality: "image",
    operations: ["image.generation"],
    capabilities: capabilities({
      sizes: ["1024x1024", "1792x1024", "1024x1792"],
      qualities: ["standard", "hd"],
      formats: ["png"],
      maxImages: 1,
      maxInputCharacters: 4_000,
    }),
    rates: [],
    asOf: "",
    defaults: { size: "1024x1024", quality: "standard" },
  },
  {
    id: "openai/dall-e-2",
    pattern: /(?:^|\/)dall-e-2$/,
    modality: "image",
    operations: ["image.generation", "image.edit", "image.variation"],
    capabilities: capabilities({
      inputs: ["text", "image"],
      sizes: ["256x256", "512x512", "1024x1024"],
      qualities: ["standard"],
      formats: ["png"],
      maxImages: OPENAI_MAX_IMAGES,
      maxInputCharacters: 1_000,
    }),
    rates: [],
    asOf: "",
    defaults: { size: "1024x1024", quality: "standard" },
  },
  {
    id: "google/imagen-4-ultra",
    pattern: /(?:^|\/)imagen-4(?:\.0)?-ultra(?:-generate)?(?:-(?:preview-)?\d+)?$/,
    modality: "image",
    operations: ["image.generation"],
    capabilities: capabilities({ sizes: IMAGEN_SIZES, formats: ["png", "jpeg"], maxImages: IMAGEN_MAX_IMAGES }),
    rates: perImage(0.06),
    asOf: CHECKED,
    defaults: { size: "1024x1024" },
  },
  {
    id: "google/imagen-4-fast",
    pattern: /(?:^|\/)imagen-4(?:\.0)?-fast(?:-generate)?(?:-(?:preview-)?\d+)?$/,
    modality: "image",
    operations: ["image.generation"],
    capabilities: capabilities({ sizes: IMAGEN_SIZES, formats: ["png", "jpeg"], maxImages: IMAGEN_MAX_IMAGES }),
    rates: perImage(0.02),
    asOf: CHECKED,
    defaults: { size: "1024x1024" },
  },
  {
    id: "google/imagen-4",
    pattern: /(?:^|\/)imagen-4(?:\.0)?(?:-generate)?(?:-(?:preview-)?\d+)?$/,
    modality: "image",
    operations: ["image.generation"],
    capabilities: capabilities({ sizes: IMAGEN_SIZES, formats: ["png", "jpeg"], maxImages: IMAGEN_MAX_IMAGES }),
    rates: perImage(0.04),
    asOf: CHECKED,
    defaults: { size: "1024x1024" },
  },
  {
    id: "google/imagen-3-fast",
    pattern: /(?:^|\/)imagen-3(?:\.0)?-fast(?:-generate)?(?:-\d+)?$/,
    modality: "image",
    operations: ["image.generation"],
    capabilities: capabilities({ sizes: IMAGEN_SIZES, formats: ["png", "jpeg"], maxImages: IMAGEN_MAX_IMAGES }),
    rates: perImage(0.02),
    asOf: CHECKED,
    defaults: { size: "1024x1024" },
  },
  {
    id: "google/imagen-3",
    pattern: /(?:^|\/)imagen-3(?:\.0)?(?:-generate)?(?:-\d+)?$/,
    modality: "image",
    operations: ["image.generation"],
    capabilities: capabilities({ sizes: IMAGEN_SIZES, formats: ["png", "jpeg"], maxImages: IMAGEN_MAX_IMAGES }),
    rates: perImage(0.04),
    asOf: CHECKED,
    defaults: { size: "1024x1024" },
  },
  {
    id: "xai/grok-imagine-image-2",
    pattern: /(?:^|\/)grok-imagine-image-2(?:\.0)?(?:-\d+)?$/,
    modality: "image",
    operations: ["image.generation"],
    capabilities: capabilities({ formats: ["jpeg"], maxImages: OPENAI_MAX_IMAGES }),
    rates: perImage(0.04),
    asOf: CHECKED,
    defaults: {},
  },
  {
    id: "xai/grok-imagine-image",
    pattern: /(?:^|\/)grok-imagine-image(?:-\d+)?$/,
    modality: "image",
    operations: ["image.generation"],
    capabilities: capabilities({ formats: ["jpeg"], maxImages: OPENAI_MAX_IMAGES }),
    rates: perImage(0.02),
    asOf: CHECKED,
    defaults: {},
  },
  {
    id: "xai/grok-2-image",
    pattern: /(?:^|\/)grok-2-image(?:-\d+)?$/,
    modality: "image",
    operations: ["image.generation"],
    capabilities: capabilities({ formats: ["jpeg"], maxImages: OPENAI_MAX_IMAGES }),
    rates: [],
    asOf: "",
    defaults: {},
  },
];
