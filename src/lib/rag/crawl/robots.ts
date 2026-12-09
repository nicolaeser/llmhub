import type { RobotsPolicy, RobotsRule } from "@/types/knowledge-crawl";

export const ROBOTS_TOKEN = "llmhubbot";
export const MAX_ROBOTS_BYTES = 512_000;
export const MAX_CRAWL_DELAY_MS = 60_000;

const MAX_RULES = 5_000;
const MAX_SITEMAPS = 50;
const MAX_RULE_LENGTH = 2_000;

type Group = { agents: string[]; rules: RobotsRule[]; crawlDelayMs: number | null };

export function emptyPolicy(): RobotsPolicy {
  return { rules: [], crawlDelayMs: null, sitemaps: [] };
}

export function blockAllPolicy(): RobotsPolicy {
  return { rules: [{ allow: false, pattern: "/" }], crawlDelayMs: null, sitemaps: [] };
}

function agentToken(value: string): string {
  return value.trim().split(/[\s/]/)[0]!.toLowerCase();
}

function normalizedPath(path: string): string {
  return path.replace(/%[0-9a-fA-F]{2}/g, (escape) => {
    const code = Number.parseInt(escape.slice(1), 16);
    const char = String.fromCharCode(code);
    return /[A-Za-z0-9\-._~]/.test(char) ? char : escape.toUpperCase();
  });
}

export function parseRobots(text: string, token = ROBOTS_TOKEN): RobotsPolicy {
  const groups: Group[] = [];
  const sitemaps: string[] = [];
  let current: Group | null = null;
  let collectingAgents = false;
  for (const rawLine of text.slice(0, MAX_ROBOTS_BYTES).split(/\r\n|\r|\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase().replace(/[\s_]/g, "-");
    const value = line.slice(colon + 1).trim();
    if (key === "sitemap" || key === "site-map") {
      if (value && sitemaps.length < MAX_SITEMAPS) sitemaps.push(value);
      continue;
    }
    if (key === "user-agent") {
      if (!current || !collectingAgents) {
        current = { agents: [], rules: [], crawlDelayMs: null };
        groups.push(current);
      }
      current.agents.push(agentToken(value));
      collectingAgents = true;
      continue;
    }
    if (!current) continue;
    collectingAgents = false;
    if ((key === "allow" || key === "disallow") && current.rules.length < MAX_RULES) {
      if (!value || value.length > MAX_RULE_LENGTH) continue;
      current.rules.push({ allow: key === "allow", pattern: normalizedPath(value) });
    } else if (key === "crawl-delay") {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds >= 0) current.crawlDelayMs = Math.min(Math.round(seconds * 1000), MAX_CRAWL_DELAY_MS);
    }
  }
  const own = groups.filter((group) => group.agents.includes(token));
  const chosen = own.length ? own : groups.filter((group) => group.agents.includes("*"));
  const delays = chosen.map((group) => group.crawlDelayMs).filter((delay): delay is number => delay !== null);
  return {
    rules: chosen.flatMap((group) => group.rules),
    crawlDelayMs: delays.length ? Math.max(...delays) : null,
    sitemaps,
  };
}

function ruleMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const parts = body.split("*");
  if (!path.startsWith(parts[0]!)) return false;
  let at = parts[0]!.length;
  for (let index = 1; index < parts.length; index += 1) {
    const part = parts[index]!;
    if (index === parts.length - 1 && anchored) {
      return path.length - part.length >= at && path.endsWith(part);
    }
    const found = path.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return anchored ? at === path.length : true;
}

function ruleLength(pattern: string): number {
  return pattern.length;
}

export function robotsAllows(policy: RobotsPolicy, url: string): boolean {
  const parsed = new URL(url);
  if (parsed.pathname === "/robots.txt") return true;
  const path = normalizedPath(`${parsed.pathname}${parsed.search}`);
  let best: RobotsRule | null = null;
  for (const rule of policy.rules) {
    if (!ruleMatches(rule.pattern, path)) continue;
    if (!best || ruleLength(rule.pattern) > ruleLength(best.pattern) || (ruleLength(rule.pattern) === ruleLength(best.pattern) && rule.allow)) {
      best = rule;
    }
  }
  return best ? best.allow : true;
}
