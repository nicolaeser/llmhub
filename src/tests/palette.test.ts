import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, onTestFinished } from "bun:test";
import de from "../../lang/de/Account.json";
import en from "../../lang/en/Account.json";
import { DEFAULT_PALETTE, PALETTES, paletteFromCookieHeader, paletteOf, writePaletteCookie } from "@/lib/utils/palette-cookie";

const MODES = ["light", "dark"] as const;
const BACKGROUNDS = ["background", "surface", "surface-secondary", "surface-tertiary", "default", "overlay", "field-background"];
const TEXTS = ["foreground", "muted", "accent", "success", "warning", "danger"];
const FILLS = ["accent", "success", "warning", "danger"];
const WCAG_AA = 4.5;

type Tokens = Record<string, string>;

const stylesheet = readFileSync("src/styles/globals.css", "utf8");
const blocks = [...stylesheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({
  selectors: (selector.split(";").at(-1) ?? "").split(",").map((part) => part.trim()),
  tokens: Object.fromEntries([...body.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()])) as Tokens,
}));

function tokensOf(selector: string): Tokens {
  return Object.assign({}, ...blocks.filter((block) => block.selectors.includes(selector)).map((block) => block.tokens));
}

function paletteTokens(palette: string, mode: (typeof MODES)[number]): Tokens {
  return {
    white: "oklch(1 0 0)",
    snow: "oklch(0.9911 0 0)",
    ...tokensOf(".light"),
    ...(mode === "dark" ? tokensOf(".dark") : {}),
    ...tokensOf(`.${mode}[data-theme="${palette}"]`),
  };
}

function resolved(tokens: Tokens, name: string): string {
  const value = tokens[name];
  const reference = /^var\(--([\w-]+)\)$/.exec(value);
  return reference ? resolved(tokens, reference[1]) : value;
}

function luminance(color: string): number {
  const channels = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/.exec(color);
  assert.ok(channels, `${color} is not an opaque oklch color`);
  const [lightness, chroma, hue] = channels.slice(1).map(Number);
  const a = chroma * Math.cos((hue * Math.PI) / 180);
  const b = chroma * Math.sin((hue * Math.PI) / 180);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clamp = (value: number) => Math.min(1, Math.max(0, value));
  return (
    0.2126 * clamp(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s) +
    0.7152 * clamp(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s) +
    0.0722 * clamp(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)
  );
}

function contrast(tokens: Tokens, first: string, second: string): number {
  const [low, high] = [luminance(resolved(tokens, first)), luminance(resolved(tokens, second))].sort((a, b) => a - b);
  return (high + 0.05) / (low + 0.05);
}

test("every palette but the default brings its own light and dark tokens", () => {
  for (const palette of PALETTES) {
    for (const mode of MODES) {
      const own = Object.keys(tokensOf(`.${mode}[data-theme="${palette}"]`));
      assert.equal(own.includes("accent"), palette !== DEFAULT_PALETTE, `${palette} ${mode}`);
    }
  }
});

test("text, status and filled colors reach WCAG AA in every palette and mode", () => {
  for (const palette of PALETTES) {
    for (const mode of MODES) {
      const tokens = paletteTokens(palette, mode);
      const pairs = [
        ...TEXTS.flatMap((text) => BACKGROUNDS.map((background) => [text, background])),
        ...FILLS.map((fill) => [`${fill}-foreground`, fill]),
      ];
      for (const [text, background] of pairs) {
        const ratio = contrast(tokens, text, background);
        assert.ok(ratio >= WCAG_AA, `${palette} ${mode}: ${text} on ${background} is ${ratio.toFixed(2)}`);
      }
    }
  }
});

test("both locales name and describe every palette", () => {
  for (const { preferences } of [en, de]) {
    for (const palette of PALETTES) {
      assert.match(preferences.paletteName, new RegExp(` ${palette} \\{[^}]+\\}`));
      assert.match(preferences.paletteDescription, new RegExp(` ${palette} \\{[^}]+\\}`));
    }
  }
});

test("palette cookies fall back to the default for missing and unknown values", () => {
  assert.equal(paletteOf(undefined), DEFAULT_PALETTE);
  assert.equal(paletteOf("neon"), DEFAULT_PALETTE);
  assert.equal(paletteOf("paper"), "paper");
  assert.equal(paletteFromCookieHeader("other=1; llmhub_palette=orchid; theme=dark"), "orchid");
  assert.equal(paletteFromCookieHeader("xllmhub_palette=orchid"), DEFAULT_PALETTE);
  assert.equal(paletteFromCookieHeader(""), DEFAULT_PALETTE);
});

test("choosing a palette stores it for a year and tells the other tabs", () => {
  const sent: unknown[] = [];
  const replaced = {
    window: { location: { protocol: "https:" } },
    document: { cookie: "" },
    BroadcastChannel: class {
      postMessage(value: unknown) {
        sent.push(value);
      }
      close() {}
    },
  };
  for (const [name, value] of Object.entries(replaced)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    onTestFinished(() => {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  writePaletteCookie("lagoon");
  assert.equal(replaced.document.cookie, "llmhub_palette=lagoon; path=/; max-age=31536000; samesite=lax; secure");
  assert.deepEqual(sent, ["palette"]);
});
