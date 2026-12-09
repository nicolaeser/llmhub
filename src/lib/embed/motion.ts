import { numberFormat } from "@/lib/embed/catalog";
import type { EmbedMotion } from "@/lib/embed/runtime";
import { COUNT_SPRING, numberSpec } from "@/lib/utils/count-up";
import type { EmbedValueFormat } from "@/types/embed";

export function embedMotion(locale: string, format: EmbedValueFormat, value: number): EmbedMotion {
  const spec = numberSpec(locale, numberFormat(format), value);
  return { frame: spec.frame, step: spec.step, spring: COUNT_SPRING };
}
