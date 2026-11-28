export const DEFAULT_OVERSCAN_PX = 800;
export const FOLLOW_SLACK_PX = 240;

export const HEIGHT_BUCKETS = [
  { px: 32, className: "h-8" },
  { px: 48, className: "h-12" },
  { px: 64, className: "h-16" },
  { px: 96, className: "h-24" },
  { px: 128, className: "h-32" },
  { px: 160, className: "h-40" },
  { px: 192, className: "h-48" },
  { px: 256, className: "h-64" },
  { px: 320, className: "h-80" },
  { px: 384, className: "h-96" },
] as const;

export type HeightBucketClass = (typeof HEIGHT_BUCKETS)[number]["className"];

export function heightBucket(px: number): HeightBucketClass {
  if (!Number.isFinite(px)) return HEIGHT_BUCKETS[0].className;
  let best: (typeof HEIGHT_BUCKETS)[number] = HEIGHT_BUCKETS[0];
  let bestDistance = Math.abs(best.px - px);
  for (const bucket of HEIGHT_BUCKETS) {
    const distance = Math.abs(bucket.px - px);
    if (distance < bestDistance || (distance === bestDistance && bucket.px > best.px)) {
      best = bucket;
      bestDistance = distance;
    }
  }
  return best.className;
}

export function windowRange({
  count,
  scrollTop,
  viewportHeight,
  heights,
  overscanPx,
}: {
  count: number;
  scrollTop: number;
  viewportHeight: number;
  heights: readonly number[];
  overscanPx: number;
}): { start: number; end: number } {
  if (count <= 0 || viewportHeight <= 0) return { start: 0, end: 0 };
  const overscan = Math.max(0, overscanPx);
  const viewTop = scrollTop - overscan;
  const viewBottom = scrollTop + viewportHeight + overscan;
  let offset = 0;
  let start = -1;
  let end = 0;
  for (let index = 0; index < count; index += 1) {
    const height = Math.max(0, heights[index] ?? 0);
    const next = offset + height;
    const hits = next > viewTop && offset < viewBottom;
    if (hits) {
      if (start < 0) start = index;
      end = index + 1;
    } else if (start >= 0 && offset >= viewBottom) {
      break;
    }
    offset = next;
  }
  if (start < 0) return { start: 0, end: 0 };
  return { start, end };
}

export function isNearBottom(scrollTop: number, viewportHeight: number, contentHeight: number, slackPx: number): boolean {
  if (contentHeight <= viewportHeight) return true;
  return contentHeight - (scrollTop + viewportHeight) <= Math.max(0, slackPx);
}

export function intersectsWindow(
  top: number,
  bottom: number,
  viewTop: number,
  viewBottom: number,
  overscanPx: number,
): boolean {
  const overscan = Math.max(0, overscanPx);
  return bottom >= viewTop - overscan && top <= viewBottom + overscan;
}
