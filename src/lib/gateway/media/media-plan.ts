import { measureSpeech } from "@/lib/gateway/media/audio-usage";
import { plannedImages } from "@/lib/gateway/media/image-usage";
import { modalityOf } from "@/lib/gateway/media/media-routes";
import { measureVideo } from "@/lib/gateway/media/video-usage";
import type { JsonMap } from "@/types/gateway";
import type { MediaMeasure, MediaModelSpec, MediaOperation } from "@/types/media";

export const PLANNED_AUDIO_BYTES_PER_SECOND = 16_000;

function uploadedBytes(form: FormData | undefined): number {
  const file = form?.get("file");
  return file && typeof file === "object" && "size" in file ? Number(file.size) || 0 : 0;
}

function plannedTranscription(operation: MediaOperation, form: FormData | undefined): MediaMeasure {
  const seconds = Math.ceil(uploadedBytes(form) / PLANNED_AUDIO_BYTES_PER_SECOND);
  return { operation, quantities: seconds > 0 ? [{ unit: "second", quantity: seconds }] : [], estimated: true };
}

function settled(build: () => MediaMeasure, operation: MediaOperation): MediaMeasure {
  try {
    return { ...build(), estimated: true };
  } catch {
    return { operation, quantities: [], estimated: true };
  }
}

export function plannedMeasure(
  operation: MediaOperation,
  body: JsonMap,
  spec: MediaModelSpec | null,
  form?: FormData,
): MediaMeasure {
  if (modalityOf(operation) === "image") return plannedImages(operation, body, spec);
  if (operation === "audio.speech") return settled(() => measureSpeech(body), operation);
  if (operation === "audio.transcription" || operation === "audio.translation") return plannedTranscription(operation, form);
  return settled(() => measureVideo(operation, body, null, spec), operation);
}
