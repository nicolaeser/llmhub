import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  HEIGHT_BUCKETS,
  heightBucket,
  intersectsWindow,
  isNearBottom,
  windowRange,
} from "@/app/(app)/logs/_components/window-range";

test("height buckets are the static classes scrolling can reserve", () => {
  assert.deepEqual(
    HEIGHT_BUCKETS.map((bucket) => bucket.className),
    ["h-8", "h-12", "h-16", "h-24", "h-32", "h-40", "h-48", "h-64", "h-80", "h-96"],
  );
  for (const bucket of HEIGHT_BUCKETS) {
    assert.equal(heightBucket(bucket.px), bucket.className);
  }
});

test("a measured height picks the nearest bucket and ties round up", () => {
  assert.equal(heightBucket(0), "h-8");
  assert.equal(heightBucket(-20), "h-8");
  assert.equal(heightBucket(39), "h-8");
  assert.equal(heightBucket(40), "h-12");
  assert.equal(heightBucket(80), "h-24");
  assert.equal(heightBucket(200), "h-48");
  assert.equal(heightBucket(1000), "h-96");
  assert.equal(heightBucket(Number.NaN), "h-8");
  assert.equal(heightBucket(Number.POSITIVE_INFINITY), "h-8");
});

test("the window covers the viewport plus overscan and excludes the rest", () => {
  const heights = [100, 100, 100, 100, 100];
  assert.deepEqual(windowRange({ count: 0, scrollTop: 0, viewportHeight: 200, heights, overscanPx: 50 }), {
    start: 0,
    end: 0,
  });
  assert.deepEqual(windowRange({ count: 5, scrollTop: 0, viewportHeight: 0, heights, overscanPx: 50 }), {
    start: 0,
    end: 0,
  });
  assert.deepEqual(windowRange({ count: 5, scrollTop: 250, viewportHeight: 100, heights, overscanPx: 0 }), {
    start: 2,
    end: 4,
  });
  assert.deepEqual(windowRange({ count: 5, scrollTop: 250, viewportHeight: 100, heights, overscanPx: 100 }), {
    start: 1,
    end: 5,
  });
  assert.deepEqual(windowRange({ count: 5, scrollTop: 0, viewportHeight: 500, heights, overscanPx: 0 }), {
    start: 0,
    end: 5,
  });
});

test("near-bottom is true when the content fits or the slack still reaches the end", () => {
  assert.equal(isNearBottom(0, 400, 300, 80), true);
  assert.equal(isNearBottom(500, 200, 700, 0), true);
  assert.equal(isNearBottom(400, 200, 700, 100), true);
  assert.equal(isNearBottom(400, 200, 700, 99), false);
  assert.equal(isNearBottom(0, 200, 700, 80), false);
});

test("a band intersects the window when overscan reaches it", () => {
  assert.equal(intersectsWindow(0, 40, 100, 200, 0), false);
  assert.equal(intersectsWindow(0, 40, 100, 200, 60), true);
  assert.equal(intersectsWindow(180, 220, 100, 200, 0), true);
  assert.equal(intersectsWindow(250, 280, 100, 200, 40), false);
  assert.equal(intersectsWindow(250, 280, 100, 200, 50), true);
});
