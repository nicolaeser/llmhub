import { gatewayPath } from "@/lib/gateway/api-paths";
import type { MediaModality, MediaOperation, MediaRoute } from "@/types/media";

export type { MediaRoute } from "@/types/media";

export const MEDIA_ROUTES: readonly MediaRoute[] = [
  {
    operation: "image.generation",
    modality: "image",
    method: "POST",
    path: "/v1/images/generations",
    summary: "Create images from a text prompt",
    streaming: true,
    async: false,
  },
  {
    operation: "image.edit",
    modality: "image",
    method: "POST",
    path: "/v1/images/edits",
    summary: "Edit or extend images from a prompt and source images",
    streaming: true,
    async: false,
  },
  {
    operation: "image.variation",
    modality: "image",
    method: "POST",
    path: "/v1/images/variations",
    summary: "Create variations of an image",
    streaming: false,
    async: false,
  },
  {
    operation: "audio.speech",
    modality: "audio",
    method: "POST",
    path: "/v1/audio/speech",
    summary: "Turn text into spoken audio",
    streaming: true,
    async: false,
  },
  {
    operation: "audio.transcription",
    modality: "audio",
    method: "POST",
    path: "/v1/audio/transcriptions",
    summary: "Transcribe audio into text in its spoken language",
    streaming: true,
    async: false,
  },
  {
    operation: "audio.translation",
    modality: "audio",
    method: "POST",
    path: "/v1/audio/translations",
    summary: "Translate spoken audio into English text",
    streaming: false,
    async: false,
  },
  {
    operation: "video.generation",
    modality: "video",
    method: "POST",
    path: "/v1/videos",
    summary: "Start a video generation job from a prompt",
    streaming: false,
    async: true,
  },
  {
    operation: "video.remix",
    modality: "video",
    method: "POST",
    path: "/v1/videos/{id}/remix",
    summary: "Start a new video job that changes a finished video",
    streaming: false,
    async: true,
  },
];

export const MEDIA_ENDPOINTS: readonly string[] = MEDIA_ROUTES.map((route) => route.path);

const ROUTE_MATCHERS = MEDIA_ROUTES.map((route) => ({
  route,
  pattern: new RegExp(`^${route.path.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{[a-z]+\}/g, "[^/]+")}/?$`),
}));

export function mediaRouteOf(endpoint: string): MediaRoute | null {
  const path = gatewayPath((endpoint.split("?")[0] ?? "").trim());
  return ROUTE_MATCHERS.find((matcher) => matcher.pattern.test(path))?.route ?? null;
}

export function modalityOf(operation: MediaOperation): MediaModality {
  return operation.slice(0, operation.indexOf(".")) as MediaModality;
}
