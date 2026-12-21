import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import ConnectStatsFigures from "@/app/(app)/providers/_components/connect-stats-figures";
import {
  connectionBreakdown,
  connectionsKey,
  dailySummary,
  modelBreakdown,
  shownDirection,
  statsDirections,
  successRate,
  successTone,
  usedDirection,
  type StatsConnections,
  type StatsDirection,
} from "@/app/(app)/providers/_components/connect-stats-view";
import { formats } from "@/i18n/formats";
import type { ConnectLinkView, ConnectShareView, ConnectStats, ConnectStatsSide, ConnectStatsSlice } from "@/types/connect";

const root = fileURLToPath(new URL("../..", import.meta.url));

const NO_TOTALS = {
  requests: 0,
  errors: 0,
  rateLimited: 0,
  promptTokens: 0,
  completionTokens: 0,
  cacheReadTokens: 0,
  cost: 0,
  avgLatencyMs: null,
};

function slice(id: string, requests: number, tokens = requests * 100, cost = requests / 100): ConnectStatsSlice {
  return { id, requests, tokens, cost };
}

function side(extra: Partial<ConnectStatsSide> = {}): ConnectStatsSide {
  return {
    from: "2026-12-15",
    to: "2026-12-21",
    days: 7,
    totals: NO_TOTALS,
    daily: [],
    connections: [],
    models: [],
    otherModels: null,
    ...extra,
  };
}

function connections(shareIds: string[], links: [string, string[]][] = []): StatsConnections {
  return {
    shares: shareIds.map((id) => ({ id, label: `Share ${id}` }) as ConnectShareView),
    links: links.map(
      ([id, accounts]) => ({ id, label: `Link ${id}`, accounts: accounts.map((providerId) => ({ providerId })) }) as ConnectLinkView,
    ),
  };
}

const USED = side({
  totals: {
    requests: 1000,
    errors: 100,
    rateLimited: 12,
    promptTokens: 1_200_000,
    completionTokens: 80_000,
    cacheReadTokens: 900_000,
    cost: 34.5,
    avgLatencyMs: 4230,
  },
  daily: [
    { day: "2026-12-15", requests: 0, tokens: 0, cost: 0 },
    { day: "2026-12-16", requests: 700, tokens: 900_000, cost: 30 },
    { day: "2026-12-17", requests: 300, tokens: 380_000, cost: 4.5 },
  ],
  connections: [slice("a", 600), slice("gone", 300), slice("b", 100)],
  models: [slice("claude-sonnet-5-5", 750), slice("gpt-5.6", 200)],
  otherModels: { count: 3, requests: 50, tokens: 5000, cost: 0.5 },
});

const LINK_TOTALS = { ...USED.totals, errors: null, rateLimited: null };

function renderFigures(locale: string, stats: ConnectStats, direction: StatsDirection, labels: [string, string][]) {
  const messages = Object.fromEntries(
    ["Common", "HubConnect"].map((name) => [name, JSON.parse(readFileSync(path.join(root, "lang", locale, `${name}.json`), "utf8"))]),
  );
  return renderToStaticMarkup(
    createElement(NextIntlClientProvider, {
      locale,
      timeZone: "America/New_York",
      formats,
      messages,
      now: new Date("2026-12-21T12:00:00.000Z"),
      onError: (error) => {
        throw error;
      },
      children: createElement(ConnectStatsFigures, { stats, direction, labels: new Map(labels) }),
    }),
  );
}

test("only directions with a connection are offered and the one with use comes first", () => {
  assert.deepEqual(statsDirections(connections([])), []);
  assert.deepEqual(statsDirections(connections([], [["l", []]])), ["links"]);
  const both = statsDirections(connections(["s"], [["l", []]]));
  assert.deepEqual(both, ["links", "shares"]);
  assert.equal(usedDirection({ range: 30, shares: side(), links: USED }, both), "links");
  assert.equal(usedDirection({ range: 30, shares: USED, links: USED }, both), "links");
  assert.equal(usedDirection({ range: 30, shares: USED, links: side() }, both), "shares");
  assert.equal(usedDirection({ range: 30, shares: side(), links: side() }, both), null);
  assert.equal(usedDirection({ range: 30, shares: side(), links: USED }, ["shares"]), null);
});

test("a picked direction gives way once its last connection is gone", () => {
  assert.equal(shownDirection("shares", ["links", "shares"]), "shares");
  assert.equal(shownDirection("links", ["shares"]), "shares");
  assert.equal(shownDirection(null, ["links", "shares"]), "links");
  assert.equal(shownDirection("shares", []), null);
});

test("the statistics reload for added, removed, and synced connections but not for other edits", () => {
  const before = connections(["s1", "s2"], [["l1", ["p1", "p2"]]]);
  const key = connectionsKey(before);
  assert.equal(connectionsKey(connections(["s2", "s1"], [["l1", ["p2", "p1"]]])), key);
  assert.equal(connectionsKey({ ...before, shares: before.shares.map((share) => ({ ...share, label: "Renamed", enabled: false })) }), key);
  assert.notEqual(connectionsKey(connections(["s1"], [["l1", ["p1", "p2"]]])), key);
  assert.notEqual(connectionsKey(connections(["s1", "s2"], [["l1", ["p1"]]])), key);
  assert.notEqual(connectionsKey(connections(["s1", "s2"], [])), key);
});

test("the success rate stays between zero and one and grades its tone", () => {
  assert.equal(successRate({ requests: 0, errors: 0 }), 0);
  assert.equal(successRate({ requests: 4, errors: 1 }), 0.75);
  assert.equal(successRate({ requests: 1, errors: 3 }), 0);
  assert.equal(successRate({ requests: 4, errors: null }), null);
  assert.deepEqual([1, 0.95, 0.9, 0.8, 0.5].map(successTone), ["success", "success", "warning", "warning", "danger"]);
});

test("the daily summary names the average and the busiest day of the chosen metric", () => {
  assert.deepEqual(dailySummary(USED.daily, "requests"), { average: 1000 / 3, day: "2026-12-16", peak: 700 });
  assert.equal(dailySummary(USED.daily, "cost")?.peak, 30);
  assert.equal(dailySummary([], "requests"), null);
  assert.equal(dailySummary([{ day: "2026-12-15", requests: 3, tokens: 0, cost: 0 }], "cost"), null);
});

test("connections without a label and beyond the listed ones fold into one row", () => {
  const known = connectionBreakdown(
    USED,
    new Map([
      ["a", "Anna"],
      ["b", "Ben"],
    ]),
  );
  assert.deepEqual(
    known.rows.map((row) => [row.id, row.share]),
    [
      ["a", 0.6],
      ["b", 0.1],
    ],
  );
  assert.deepEqual(known.rest, { count: 1, share: 0.3, requests: 300, tokens: 30_000, cost: 3 });

  const ids = Array.from({ length: 10 }, (_, index) => `c${index}`);
  const many = side({ totals: { ...NO_TOTALS, requests: 10 }, connections: ids.map((id) => slice(id, 1)) });
  const capped = connectionBreakdown(many, new Map(ids.map((id) => [id, id])));
  assert.equal(capped.rows.length, 8);
  assert.equal(capped.rest?.count, 2);
  assert.equal(connectionBreakdown(many, new Map()).rest?.share, 1);
  assert.equal(connectionBreakdown(side(), new Map()).rest, null);
});

test("models keep the server order and the others row carries its share", () => {
  const models = modelBreakdown(USED);
  assert.deepEqual(
    models.rows.map((row) => [row.id, row.share]),
    [
      ["claude-sonnet-5-5", 0.75],
      ["gpt-5.6", 0.2],
    ],
  );
  assert.deepEqual(models.rest, { count: 3, share: 0.05, requests: 50, tokens: 5000, cost: 0.5 });
  assert.deepEqual(modelBreakdown(side()), { rows: [], rest: null });
});

test("the figures read well in both languages and name days in UTC", () => {
  const stats: ConnectStats = { range: 30, shares: USED, links: side() };
  const labels: [string, string][] = [
    ["a", "Anna"],
    ["b", "Ben"],
  ];
  const english = renderFigures("en", stats, "shares", labels);
  assert.match(english, /What connected hubs used through this hub, Dec 15\s–\s21, 2026 \(UTC\)\./);
  assert.match(english, /This hub keeps this data for 7 days, so older use is not included\./);
  assert.match(english, /Calculated from model prices, not an invoice/);
  assert.match(english, /1\.2M input, 80K output/);
  assert.match(english, /Success rate[^]*90%/);
  assert.match(english, /Average latency 4,230 ms/);
  assert.doesNotMatch(english, /Failed requests are not included/);
  assert.match(english, /12 requests hit a limit/);
  assert.match(english, /333\.3 a day on average, most on Dec 16 \(700\)\./);
  assert.match(english, /Anna[^]*60%[^]*Ben[^]*1 other connection[^]*30%/);
  assert.match(english, /aria-valuetext="75%"/);
  assert.match(english, /3 other models/);
  assert.doesNotMatch(english, />gone</);

  const german = renderFigures("de", stats, "shares", labels);
  assert.match(german, /Was verbundene Hubs über diesen Hub genutzt haben, 15\.–21\. Dez\. 2026 \(UTC\)\./);
  assert.match(german, /Dieser Hub bewahrt diese Daten 7 Tage auf, ältere Nutzung ist deshalb nicht enthalten\./);
  assert.match(german, /Im Schnitt 333,3 pro Tag, am meisten am 16\. Dez\. \(700\)\./);
  assert.match(german, /12 Anfragen an einem Limit gescheitert/);
});

test("the links side shows latency instead of failure figures it cannot know", () => {
  const stats: ConnectStats = { range: 7, shares: side(), links: { ...USED, totals: LINK_TOTALS } };
  const english = renderFigures("en", stats, "links", [["a", "Anna"]]);
  assert.match(english, /What this hub used through the accounts shared with it now/);
  assert.match(english, /Failed requests are not included/);
  assert.match(english, />Average latency<[^]*>4,230 ms</);
  assert.doesNotMatch(english, /Success rate|hit a limit/);
  const german = renderFigures("de", stats, "links", [["a", "Anna"]]);
  assert.match(german, /Fehlgeschlagene Anfragen sind nicht enthalten/);
  assert.match(german, />Mittlere Latenz<[^]*>4\.230 ms</);
  assert.doesNotMatch(german, /Erfolgsquote|Limit gescheitert/);
});

test("a single connection skips its breakdown and an idle side explains itself", () => {
  const single = { ...USED, connections: [slice("a", 1000)] };
  const stats: ConnectStats = { range: 7, shares: single, links: side() };
  const used = renderFigures("en", stats, "shares", [["a", "Anna"]]);
  assert.doesNotMatch(used, /By connection|This hub keeps this data/);
  assert.match(used, /By model/);

  const idle = renderFigures("en", stats, "links", []);
  assert.match(idle, /No use in the last 7 days/);
  assert.match(idle, /once a request through a shared account succeeds/);
  assert.doesNotMatch(idle, /Success rate/);
  assert.match(renderFigures("de", stats, "links", []), /Keine Nutzung in den letzten 7 Tagen/);
  const today: ConnectStats = { ...stats, links: { ...side(), days: 1 } };
  assert.match(renderFigures("en", today, "links", []), /No use today/);
  assert.match(renderFigures("de", today, "links", []), /Heute keine Nutzung/);
});
