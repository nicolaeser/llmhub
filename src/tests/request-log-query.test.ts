import "./support/recorded-db";
import { recordedFilter, rowMatches } from "./support/recorded-where";
import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  createdAtRange,
  logFilterParams,
  logFiltersFromSearch,
  logsHref,
  parseLogFilters,
  zonedLogFilters,
} from "@/lib/gateway/request-logs/request-log-query";
import { auditLogWhere, requestLogWhere, spendEventWhere } from "@/lib/gateway/request-logs/request-log-where";

const LOG = {
  userId: "someone",
  keyId: "k1",
  orgId: "org_a",
  model: "m",
  requestedModel: "m-alias",
  status: 429,
  endpoint: "/v1/chat/completions",
  labels: [] as string[],
  sessionId: "",
  piiInput: [] as string[],
  piiOutput: [] as string[],
  createdAt: new Date("2026-10-03T00:00:00.000Z"),
};

async function logMatches(where: ReturnType<typeof requestLogWhere>, change: Partial<typeof LOG> = {}): Promise<boolean> {
  return rowMatches({ ...LOG, ...change }, await recordedFilter("RequestLog", where));
}

test("parseLogFilters trims strings, caps lengths, and reads the PII flag from query strings", () => {
  const filters = parseLogFilters({ model: "  gpt  ", status: "4001", pii: "1", keyId: 7, extra: "x" });
  assert.deepEqual(filters, {
    model: "gpt",
    requestedModel: "",
    status: "400",
    endpoint: "",
    keyId: "",
    userId: "",
    label: "",
    session: "",
    pii: true,
    guardrail: "",
    guardrailHit: "",
    from: "",
    to: "",
  });
  assert.equal(parseLogFilters(null).pii, false);
  assert.equal(parseLogFilters({ pii: true }).pii, true);
});

test("createdAtRange includes the whole end day for date-only input", () => {
  assert.deepEqual(createdAtRange("2026-10-01", "2026-10-06"), {
    gte: new Date("2026-10-01T00:00:00.000Z"),
    lt: new Date("2026-10-07T00:00:00.000Z"),
  });
  assert.deepEqual(createdAtRange("", "2026-10-06T12:00:00.000Z"), {
    lte: new Date("2026-10-06T12:00:00.000Z"),
  });
  assert.equal(createdAtRange("nope", ""), undefined);
});

test("createdAtRange reads instants with offsets and treats wall-clock input without one as UTC", () => {
  assert.deepEqual(createdAtRange("2026-10-01T00:00:00+02:00", "2026-10-06T23:59:59.999+02:00"), {
    gte: new Date("2026-09-30T22:00:00.000Z"),
    lte: new Date("2026-10-06T21:59:59.999Z"),
  });
  assert.deepEqual(createdAtRange("2026-10-06T12:00", ""), { gte: new Date("2026-10-06T12:00:00.000Z") });
});

test("zonedLogFilters turns date filters into instants for whole days in the console time zone", () => {
  const filters = parseLogFilters({ model: "m", from: "2026-10-01", to: "2026-10-06" });
  assert.deepEqual(zonedLogFilters(filters, "Europe/Berlin"), {
    ...filters,
    from: "2026-09-30T22:00:00.000Z",
    to: "2026-10-06T21:59:59.999Z",
  });
  assert.deepEqual(zonedLogFilters(filters, "UTC"), {
    ...filters,
    from: "2026-10-01T00:00:00.000Z",
    to: "2026-10-06T23:59:59.999Z",
  });
  assert.deepEqual(zonedLogFilters(filters, "America/New_York"), {
    ...filters,
    from: "2026-10-01T04:00:00.000Z",
    to: "2026-10-07T03:59:59.999Z",
  });
});

test("zonedLogFilters follows daylight saving changes and leaves unambiguous or invalid input alone", () => {
  const dst = zonedLogFilters(parseLogFilters({ from: "2026-10-25", to: "2026-10-25" }), "Europe/Berlin");
  assert.equal(dst.from, "2026-10-24T22:00:00.000Z");
  assert.equal(dst.to, "2026-10-25T22:59:59.999Z");
  const winter = zonedLogFilters(parseLogFilters({ from: "2026-12-01" }), "Europe/Berlin");
  assert.equal(winter.from, "2026-11-30T23:00:00.000Z");
  assert.equal(winter.to, "");
  const wallClock = zonedLogFilters(parseLogFilters({ from: "2026-10-06T12:00" }), "Europe/Berlin");
  assert.equal(wallClock.from, "2026-10-06T10:00:00.000Z");
  const instants = parseLogFilters({ from: "2026-10-06T12:00:00.000Z", to: "2026-10-07T12:00:00+05:30" });
  assert.deepEqual(zonedLogFilters(instants, "Europe/Berlin"), instants);
  const invalid = parseLogFilters({ from: "2026-13-45", to: "nope" });
  assert.deepEqual(zonedLogFilters(invalid, "Europe/Berlin"), invalid);
});

test("zoned date filters select the same rows on the server as the console shows for those days", async () => {
  const zoned = zonedLogFilters(parseLogFilters({ from: "2026-10-01", to: "2026-10-06" }), "Europe/Berlin");
  const where = requestLogWhere(zoned, {});
  assert.equal(await logMatches(where, { createdAt: new Date("2026-09-30T22:00:00.000Z") }), true);
  assert.equal(await logMatches(where, { createdAt: new Date("2026-10-06T21:59:59.999Z") }), true);
  assert.equal(await logMatches(where, { createdAt: new Date("2026-09-30T21:59:59.999Z") }), false);
  assert.equal(await logMatches(where, { createdAt: new Date("2026-10-06T22:00:00.000Z") }), false);
});

test("requestLogWhere intersects another user filter with the owner scope instead of replacing it", async () => {
  const filters = parseLogFilters({ userId: "someone", keyId: "k1", status: "429", endpoint: "/v1/chat" });
  assert.equal(await logMatches(requestLogWhere(filters, { userId: "me" })), false);
  assert.equal(await logMatches(requestLogWhere(filters, { userId: "me" }), { userId: "me" }), false);
  assert.equal(await logMatches(requestLogWhere(filters, { userId: "someone" })), true);
  assert.equal(await logMatches(requestLogWhere(filters, {})), true);
  assert.equal(await logMatches(requestLogWhere(filters, {}), { status: 200 }), false);
  assert.equal(await logMatches(requestLogWhere(filters, {}), { endpoint: "/v2/chat" }), false);
  assert.equal(await logMatches(requestLogWhere(parseLogFilters({ endpoint: "1_0%" }), {}), { endpoint: "/v1/x" }), false);
  assert.equal(await logMatches(requestLogWhere(parseLogFilters({ endpoint: "1_0%" }), {}), { endpoint: "/v1_0%/x" }), true);
});

test("requestLogWhere keeps company users inside their company", async () => {
  const filters = parseLogFilters({ keyId: "k1" });
  assert.equal(await logMatches(requestLogWhere(filters, { orgId: "org_a" })), true);
  assert.equal(await logMatches(requestLogWhere(filters, { orgId: "org_b" })), false);
  assert.equal(await logMatches(requestLogWhere(filters, { orgId: "org_a", userId: "me" })), false);
  assert.equal(await logMatches(requestLogWhere(filters, { orgId: "org_a", userId: "me" }), { userId: "me" }), true);
  assert.equal(await logMatches(requestLogWhere(filters, { orgId: "org_a" }), { keyId: "k2" }), false);
});

test("requestLogWhere filters PII rows across prompt and response markers", async () => {
  const where = requestLogWhere(parseLogFilters({ pii: true, status: "abc" }), {});
  assert.equal(await logMatches(where), false);
  assert.equal(await logMatches(where, { piiInput: ["EMAIL_ADDRESS"] }), true);
  assert.equal(await logMatches(where, { piiOutput: ["PERSON"], status: 200 }), true);
});

test("spend and audit filters reuse the scope and date range", async () => {
  const filters = parseLogFilters({ model: "m", keyId: "k", from: "2026-10-01", pii: true, endpoint: "/v1" });
  const event = { keyId: "k", model: "m", userId: "me", orgId: "", createdAt: new Date("2026-10-01T00:00:00.000Z") };
  const spend = await recordedFilter("SpendEvent", spendEventWhere(filters, { userId: "me" }));
  assert.equal(rowMatches(event, spend), true);
  assert.equal(rowMatches({ ...event, userId: "other" }, spend), false);
  assert.equal(rowMatches({ ...event, createdAt: new Date("2026-09-30T23:59:59.999Z") }, spend), false);
  const audit = { objectType: "provider", createdAt: new Date("2026-10-02T00:00:00.000Z") };
  assert.equal(rowMatches(audit, await recordedFilter("GatewayAuditLog", auditLogWhere(filters, true))), true);
  assert.equal(rowMatches({ ...audit, createdAt: new Date(0) }, await recordedFilter("GatewayAuditLog", auditLogWhere(filters, true))), false);
  assert.equal(
    rowMatches({ ...audit, createdAt: new Date(0) }, await recordedFilter("GatewayAuditLog", auditLogWhere(parseLogFilters({}), true))),
    true,
  );
  const hidden = await recordedFilter("GatewayAuditLog", auditLogWhere(parseLogFilters({}), false));
  for (const objectType of ["provider", "account_routing", "provider_sub_add", "connect_share", "connect_link"]) {
    assert.equal(rowMatches({ ...audit, objectType }, hidden), false, objectType);
  }
  assert.equal(rowMatches({ ...audit, objectType: "key" }, hidden), true);
});

test("log filters round-trip through URL params and drop empty values", () => {
  const filters = parseLogFilters({ keyId: "k1", userId: "u1", session: "run-1", pii: true, from: "2026-10-01" });
  const params = logFilterParams(filters);
  assert.deepEqual(params, {
    model: null,
    requestedModel: null,
    status: null,
    endpoint: null,
    keyId: "k1",
    userId: "u1",
    label: null,
    session: "run-1",
    pii: "1",
    guardrail: null,
    guardrailHit: null,
    from: "2026-10-01",
    to: null,
  });
  const search = new URLSearchParams(Object.entries(params).flatMap(([name, value]) => (value === null ? [] : [[name, value]])));
  assert.deepEqual(logFiltersFromSearch(`?${search}`), filters);
  assert.deepEqual(logFiltersFromSearch("?keyId=%20k2%20&tab=x&pii=0"), parseLogFilters({ keyId: "k2" }));
  assert.deepEqual(logFiltersFromSearch(""), parseLogFilters({}));
});

test("logsHref links to the filtered logs and to the plain page without filters", () => {
  assert.equal(logsHref({ keyId: "k 1" }), "/logs?keyId=k+1");
  assert.equal(logsHref({ userId: "u1", pii: false }), "/logs?userId=u1");
  assert.equal(logsHref({}), "/logs");
});
