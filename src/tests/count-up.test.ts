import assert from "node:assert/strict";
import { test } from "bun:test";
import { createFormatter } from "next-intl";
import { formats, type NumberFormatName } from "@/i18n/formats";
import {
  COUNT_SPRING,
  countPlan,
  frameFormat,
  numberSpec,
  restThreshold,
  springSettled,
  springStep,
  type SpringState,
} from "@/lib/utils/count-up";

const NBSP = " ";

function frames(locale: string, name: NumberFormatName, value: number) {
  const spec = numberSpec(locale, formats.number[name], value);
  return { spec, text: frameFormat(spec) };
}

function settle(from: number, to: number, step: number) {
  const threshold = restThreshold(from, to, step);
  let state: SpringState = { position: from, velocity: 0 };
  const path = [from];
  let seconds = 0;
  while (!springSettled(state, to, threshold) && seconds < 10) {
    state = springStep(state, to, 1 / 60);
    seconds += 1 / 60;
    path.push(state.position);
  }
  return { path, seconds, state };
}

test("the last frame of every named format matches the static console text", () => {
  const values: Array<[NumberFormatName, number]> = [
    ["money", 1234.5],
    ["money", 0.00034],
    ["money", 0],
    ["currency", 98765.432],
    ["integer", 1234567],
    ["percent", 0.1234],
    ["percent", 0.5],
    ["compact", 1234567],
    ["compact", 950],
  ];
  for (const locale of ["en", "de"]) {
    const format = createFormatter({ locale, formats });
    for (const [name, value] of values) {
      assert.equal(frames(locale, name, value).text(value), format.number(value, name), `${locale} ${name} ${value}`);
    }
  }
});

test("frames keep the decimals of the final value so the width does not jump", () => {
  const en = frames("en", "money", 1234.5);
  assert.equal(en.spec.step, 0.01);
  assert.equal(en.text(0), "$0.00");
  assert.equal(en.text(617.2), "$617.20");
  assert.equal(en.text(1234.5), "$1,234.50");

  const de = frames("de", "money", 1234.5);
  assert.equal(de.text(0), `0,00${NBSP}$`);
  assert.equal(de.text(617.2), `617,20${NBSP}$`);
  assert.equal(de.text(1234.5), `1.234,50${NBSP}$`);

  const tiny = frames("en", "money", 0.00034);
  assert.equal(tiny.spec.step, 0.0001);
  assert.equal(tiny.text(0.0001), "$0.0001");
  assert.equal(tiny.text(0), "$0.0000");

  assert.equal(frames("en", "integer", 1234567).text(1000.6), "1,001");
  assert.equal(frames("de", "integer", 1234567).text(1000.6), "1.001");
});

test("percent frames scale the visible step to the ratio", () => {
  const en = frames("en", "percent", 0.1234);
  assert.equal(en.text(0.05), "5.0%");
  assert.equal(en.text(0.1234), "12.3%");
  assert.ok(Math.abs(en.spec.step - 0.001) < 1e-12);

  const de = frames("de", "percent", 0.1234);
  assert.equal(de.text(0.05), `5,0${NBSP}%`);

  const whole = frames("en", "percent", 0.5);
  assert.equal(whole.text(0.254), "25%");
  assert.ok(Math.abs(whole.spec.step - 0.01) < 1e-12);
});

test("compact frames keep the significant digits and derive the step from the magnitude", () => {
  const en = frames("en", "compact", 1234567);
  assert.equal(en.spec.step, 10_000);
  assert.equal(en.text(1234567), "1.23M");
  assert.equal(en.text(523400), "523K");

  const de = frames("de", "compact", 1234567);
  assert.equal(de.text(1234567), `1,23${NBSP}Mio.`);

  assert.equal(frames("en", "compact", 950).spec.step, 1);
});

test("frames never show a negative zero", () => {
  const { text } = frames("en", "money", 12);
  assert.equal(text(-0.001), "$0.00");
  assert.equal(text(-3), "-$3.00");
});

test("countPlan animates only visible changes and honors reduced motion", () => {
  assert.deepEqual(countPlan(null, 12, { reduced: false, fromZero: false, step: 0.01 }), {
    from: 12,
    to: 12,
    animate: false,
  });
  assert.deepEqual(countPlan(null, 12, { reduced: false, fromZero: true, step: 0.01 }), {
    from: 0,
    to: 12,
    animate: true,
  });
  assert.equal(countPlan(null, 12, { reduced: true, fromZero: true, step: 0.01 }).animate, false);
  assert.equal(countPlan(12, 12.004, { reduced: false, fromZero: false, step: 0.01 }).animate, false);
  assert.equal(countPlan(12, 12.01, { reduced: false, fromZero: false, step: 0.01 }).animate, true);
  assert.equal(countPlan(null, 0, { reduced: false, fromZero: true, step: 1 }).animate, false);
  assert.equal(countPlan(5, Number.NaN, { reduced: false, fromZero: false, step: 1 }).animate, false);
  assert.deepEqual(countPlan(Number.NaN, 5, { reduced: false, fromZero: false, step: 1 }), {
    from: 5,
    to: 5,
    animate: false,
  });
});

test("the count spring matches the app constants", () => {
  assert.deepEqual(COUNT_SPRING, { damping: 26, stiffness: 90, mass: 1 });
});

test("the spring converges without overshoot in both directions", () => {
  for (const [from, to, step] of [
    [0, 1234.5, 0.01],
    [1234.5, 12, 0.01],
    [0, 1_234_567, 1],
    [12.3, 12.45, 0.01],
  ]) {
    const { path, seconds, state } = settle(from, to, step);
    assert.ok(seconds < 2.5, `${from} to ${to} settled after ${seconds}s`);
    assert.ok(Math.abs(state.position - to) <= restThreshold(from, to, step));
    const up = to > from;
    for (let index = 1; index < path.length; index += 1) {
      assert.ok(up ? path[index] >= path[index - 1] : path[index] <= path[index - 1], "monotonic");
      assert.ok(up ? path[index] <= to : path[index] >= to, "no overshoot");
    }
  }
});

test("the spring is frame-rate independent and clamps a running retarget", () => {
  let slow: SpringState = { position: 0, velocity: 0 };
  let fast: SpringState = { position: 0, velocity: 0 };
  for (let frame = 0; frame < 30; frame += 1) slow = springStep(slow, 100, 1 / 30);
  for (let frame = 0; frame < 120; frame += 1) fast = springStep(fast, 100, 1 / 120);
  assert.ok(Math.abs(slow.position - fast.position) < 0.5);

  const moving: SpringState = { position: 90, velocity: 400 };
  assert.deepEqual(springStep(moving, 91, 1 / 60), { position: 91, velocity: 0 });
  assert.deepEqual(springStep({ position: 5, velocity: 0 }, 5, 1), { position: 5, velocity: 0 });
});
