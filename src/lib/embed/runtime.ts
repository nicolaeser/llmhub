export type EmbedMotion = {
  frame: Intl.NumberFormatOptions;
  step: number;
  spring: { damping: number; stiffness: number; mass: number };
};

export type EmbedBoot = {
  dataUrl: string | null;
  pollMs: number;
  maxPollMs: number;
  locale: string;
  value: number | null;
  motion: EmbedMotion | null;
  gone: string;
};

export type EmbedPayload =
  | {
      state: "ok";
      value: number;
      text: string;
      hint: string;
      meter: number | null;
      tone: string;
      spark: { line: string; area: string } | null;
      motion: EmbedMotion | null;
    }
  | { state: "unavailable"; hint: string };

export function embedRuntime(boot: EmbedBoot): void {
  const root = document.querySelector<HTMLElement>("[data-root]");
  if (!root) return;
  const shown = root.querySelector<HTMLElement>("[data-value]");
  const spoken = root.querySelector<HTMLElement>("[data-final]");
  const hint = root.querySelector<HTMLElement>("[data-hint]");
  const fill = root.querySelector<SVGRectElement>("[data-fill]");
  const line = root.querySelector<SVGPathElement>("[data-line]");
  const area = root.querySelector<SVGPathElement>("[data-area]");
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let position = boot.value;
  let velocity = 0;
  let handle = 0;
  let failures = 0;
  let timer = 0;
  let stopped = false;

  const settle = (target: number, text: string) => {
    position = target;
    velocity = 0;
    if (shown) shown.textContent = text;
  };

  const animate = (target: number, text: string, motion: EmbedMotion | null) => {
    cancelAnimationFrame(handle);
    const from = position;
    if (!motion || reduced || from === null || Math.abs(target - from) < motion.step * (1 - 1e-9)) {
      settle(target, text);
      return;
    }
    const frameFormat = new Intl.NumberFormat(boot.locale, motion.frame);
    const threshold = Math.max(motion.step / 2, Math.abs(target - from) * 1e-3);
    let last = performance.now();
    const tick = (now: number) => {
      let left = Math.min(Math.max(0, now - last), 64) / 1000;
      last = now;
      let current = position ?? target;
      while (left > 0) {
        const h = Math.min(left, 1 / 240);
        left -= h;
        const offset = current - target;
        velocity += ((-motion.spring.stiffness * offset - motion.spring.damping * velocity) / motion.spring.mass) * h;
        current += velocity * h;
        if (current === target || Math.sign(current - target) !== Math.sign(offset)) {
          current = target;
          break;
        }
      }
      if (Math.abs(current - target) <= threshold) {
        settle(target, text);
        return;
      }
      position = current;
      if (shown) shown.textContent = frameFormat.format(current);
      handle = requestAnimationFrame(tick);
    };
    handle = requestAnimationFrame(tick);
  };

  const apply = (payload: EmbedPayload) => {
    root.dataset.stale = "false";
    if (hint) hint.textContent = payload.hint;
    if (payload.state !== "ok") {
      root.dataset.state = "unavailable";
      return;
    }
    root.dataset.state = "ok";
    root.dataset.tone = payload.tone;
    if (spoken) spoken.textContent = payload.text;
    animate(payload.value, payload.text, payload.motion);
    if (fill && payload.meter !== null) fill.setAttribute("width", `${Math.round(payload.meter * 1000) / 10}%`);
    if (line && area && payload.spark) {
      line.setAttribute("d", payload.spark.line);
      area.setAttribute("d", payload.spark.area);
    }
  };

  const schedule = () => {
    if (stopped || !boot.dataUrl) return;
    window.clearTimeout(timer);
    const delay = Math.min(boot.maxPollMs, boot.pollMs * 2 ** Math.min(failures, 5));
    timer = window.setTimeout(poll, delay);
  };

  const poll = async () => {
    if (stopped || !boot.dataUrl) return;
    if (document.hidden) return;
    try {
      const response = await fetch(boot.dataUrl, {
        cache: "no-store",
        credentials: "omit",
        headers: { accept: "application/json" },
      });
      if (response.status === 404) {
        stopped = true;
        apply({ state: "unavailable", hint: boot.gone });
        return;
      }
      if (!response.ok) throw new Error(String(response.status));
      apply((await response.json()) as EmbedPayload);
      failures = 0;
    } catch {
      failures += 1;
      if (failures > 1) root.dataset.stale = "true";
    }
    schedule();
  };

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void poll();
  });
  if (boot.value !== null && boot.motion && !reduced && shown) {
    const final = shown.textContent ?? "";
    position = 0;
    animate(boot.value, final, boot.motion);
  }
  schedule();
}
