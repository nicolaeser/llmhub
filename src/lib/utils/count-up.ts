export interface NumberSpec {
  locale: string;
  frame: Intl.NumberFormatOptions;
  step: number;
}

export interface CountPlan {
  from: number;
  to: number;
  animate: boolean;
}

export interface SpringConfig {
  damping: number;
  stiffness: number;
  mass: number;
}

export interface SpringState {
  position: number;
  velocity: number;
}

export const COUNT_SPRING: SpringConfig = { damping: 26, stiffness: 90, mass: 1 };

const MAX_SUBSTEP_SECONDS = 1 / 240;
const REST_SHARE = 1e-3;
const STEP_TOLERANCE = 1 - 1e-9;

function magnitude(value: number): number {
  return value === 0 || !Number.isFinite(value) ? 0 : Math.floor(Math.log10(Math.abs(value)));
}

function quietSign(options: Intl.NumberFormatOptions): Intl.NumberFormatOptions["signDisplay"] {
  return options.signDisplay === undefined || options.signDisplay === "auto" ? "negative" : options.signDisplay;
}

export function numberSpec(locale: string, options: Intl.NumberFormatOptions, value: number): NumberSpec {
  const signDisplay = quietSign(options);
  if (options.notation === "compact") {
    const digits = options.maximumSignificantDigits;
    const step = digits
      ? Math.pow(10, magnitude(value) - digits + 1)
      : Math.pow(10, -(options.maximumFractionDigits ?? 0));
    return { locale, frame: { ...options, signDisplay }, step };
  }
  const parts = Number.isFinite(value) ? new Intl.NumberFormat(locale, options).formatToParts(value) : [];
  const decimals = parts
    .filter((part) => part.type === "fraction")
    .reduce((total, part) => total + part.value.length, 0);
  const scale = options.style === "percent" ? 100 : 1;
  return {
    locale,
    frame: {
      ...options,
      signDisplay,
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
      minimumSignificantDigits: undefined,
      maximumSignificantDigits: undefined,
      roundingPriority: undefined,
    },
    step: Math.pow(10, -decimals) / scale,
  };
}

export function frameFormat(spec: NumberSpec): (value: number) => string {
  const formatter = new Intl.NumberFormat(spec.locale, spec.frame);
  return (value) => formatter.format(value);
}

export function countPlan(
  previous: number | null,
  next: number,
  options: { reduced: boolean; fromZero: boolean; step: number },
): CountPlan {
  if (!Number.isFinite(next)) return { from: next, to: next, animate: false };
  const start = previous ?? (options.fromZero ? 0 : next);
  const from = Number.isFinite(start) ? start : next;
  const visible = Math.abs(next - from) >= options.step * STEP_TOLERANCE;
  return { from, to: next, animate: !options.reduced && visible };
}

export function restThreshold(from: number, to: number, step: number): number {
  return Math.max(step / 2, Math.abs(to - from) * REST_SHARE);
}

export function springStep(
  state: SpringState,
  target: number,
  seconds: number,
  config: SpringConfig = COUNT_SPRING,
): SpringState {
  let { position, velocity } = state;
  let left = Math.max(0, seconds);
  while (left > 0) {
    const h = Math.min(left, MAX_SUBSTEP_SECONDS);
    left -= h;
    const offset = position - target;
    const acceleration = (-config.stiffness * offset - config.damping * velocity) / config.mass;
    velocity += acceleration * h;
    position += velocity * h;
    const after = position - target;
    if (after === 0 || Math.sign(after) !== Math.sign(offset)) return { position: target, velocity: 0 };
  }
  return { position, velocity };
}

export function springSettled(state: SpringState, target: number, threshold: number): boolean {
  return Math.abs(state.position - target) <= threshold;
}
