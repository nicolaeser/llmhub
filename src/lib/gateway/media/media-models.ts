import { IMAGE_MODELS } from "@/lib/gateway/media/registry-image";
import { AUDIO_MODELS } from "@/lib/gateway/media/registry-audio";
import { VIDEO_MODELS } from "@/lib/gateway/media/registry-video";
import type { MediaModelSpec } from "@/types/media";

export type { MediaCapabilities, MediaModelSpec } from "@/types/media";

export const MEDIA_MODELS: readonly MediaModelSpec[] = [...IMAGE_MODELS, ...AUDIO_MODELS, ...VIDEO_MODELS];

export function mediaSpecFor(names: readonly string[]): MediaModelSpec | null {
  for (const name of names) {
    const lower = name.trim().toLowerCase();
    if (!lower) continue;
    const spec = MEDIA_MODELS.find((entry) => entry.pattern.test(lower));
    if (spec) return spec;
  }
  return null;
}
