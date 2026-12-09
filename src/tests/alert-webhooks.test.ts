import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test, { afterEach, beforeEach } from "node:test";
import { alertWebhooksSchema } from "@/schemas/settings";
import { recordedDb } from "./support/recorded-db";
import { matchesWhere } from "./support/db-match";

const db = {
  enterprise: {} as Record<string, unknown>,
  audit: [] as { action: string; afterJson: string }[],
};

recordedDb.base = {
  Setting: {
    first: (call) =>
      matchesWhere({ key: "enterprise" }, call.where) ? { key: "enterprise", value: JSON.stringify(db.enterprise) } : null,
  },
  GatewayAuditLog: {
    create: (call) => {
      db.audit.push(call.data as (typeof db.audit)[number]);
      return call.data;
    },
  },
};
delete process.env.REDIS_URL;

const realFetch = globalThis.fetch;
let calls: { url: string; headers: Record<string, string>; body: string }[] = [];

beforeEach(() => {
  db.enterprise = {};
  db.audit = [];
  calls = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: String(init?.body ?? ""),
    });
    return new Response("ok");
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

test("normalizeEnterprise migrates the single legacy webhook to every event", async () => {
  const { normalizeEnterprise } = await import("@/lib/settings/enterprise");
  const ent = normalizeEnterprise({
    alert_webhook: " https://hooks.example.test/legacy ",
    alert_webhook_secret: "whsec",
  });
  assert.deepEqual(ent.alert_webhooks, [
    {
      id: "legacy",
      url: "https://hooks.example.test/legacy",
      secret: "whsec",
      format: "json",
      events: [
        "upstream_exhaustion",
        "budget_threshold",
        "provider_models_changed",
        "spend_anomaly",
        "key_expiring",
        "key_blocked",
        "pii_blocked",
        "emergency_sign_in",
        "error_rate_spike",
        "latency_spike",
        "archive_failed",
      ],
    },
  ]);
  assert.deepEqual(normalizeEnterprise({}).alert_webhooks, []);
});

test("normalizeEnterprise keeps the webhook list and drops unknown events and broken entries", async () => {
  const { normalizeEnterprise } = await import("@/lib/settings/enterprise");
  const ent = normalizeEnterprise({
    alert_webhook: "https://hooks.example.test/legacy",
    alert_webhooks: [
      { id: "a", url: "https://a.test", secret: "", format: "discord", events: ["budget_threshold", "nope", 3] },
      { id: "s", url: "https://s.test", secret: "", format: "slack", events: ["pii_blocked"] },
      { id: "", url: "https://missing-id.test", events: ["budget_threshold"] },
      { id: "b", url: "  ", events: ["budget_threshold"] },
      "garbage",
    ],
  });
  assert.deepEqual(ent.alert_webhooks, [
    { id: "a", url: "https://a.test", secret: "", format: "json", events: ["budget_threshold"] },
    { id: "s", url: "https://s.test", secret: "", format: "slack", events: ["pii_blocked"] },
  ]);
});

test("alertWebhooksSchema requires an http(s) URL, at least one known event, and a bounded list", () => {
  const valid = {
    id: null,
    url: "https://hooks.example.test",
    secret: "",
    clearSecret: false,
    format: "teams",
    events: ["budget_threshold", "spend_anomaly"],
  };
  assert.equal(alertWebhooksSchema.safeParse([valid]).success, true);
  assert.equal(alertWebhooksSchema.safeParse([{ ...valid, format: "discord" }]).success, false);
  assert.equal(alertWebhooksSchema.safeParse([{ ...valid, url: "" }]).success, false);
  assert.equal(alertWebhooksSchema.safeParse([{ ...valid, url: "ftp://hooks.example.test" }]).success, false);
  assert.equal(alertWebhooksSchema.safeParse([{ ...valid, events: [] }]).success, false);
  assert.equal(alertWebhooksSchema.safeParse([{ ...valid, events: ["unknown"] }]).success, false);
  assert.equal(alertWebhooksSchema.safeParse(Array.from({ length: 21 }, () => valid)).success, false);
});

test("fireAlert delivers only to webhooks subscribed to the event, each with its own signature", async () => {
  const { fireAlert } = await import("@/lib/alerts/notify");
  db.enterprise = {
    alert_webhooks: [
      { id: "ops", url: "https://ops.test/hook", secret: "ops-secret", events: ["upstream_exhaustion"] },
      {
        id: "finance",
        url: "https://finance.test/hook",
        secret: "",
        events: ["budget_threshold", "upstream_exhaustion"],
      },
      { id: "models", url: "https://models.test/hook", secret: "m", events: ["provider_models_changed"] },
    ],
  };

  await fireAlert("upstream_exhaustion", "no healthy deployment");

  assert.deepEqual(calls.map((c) => c.url).sort(), ["https://finance.test/hook", "https://ops.test/hook"]);
  const ops = calls.find((c) => c.url === "https://ops.test/hook");
  const finance = calls.find((c) => c.url === "https://finance.test/hook");
  assert.ok(ops && finance);
  const expected = createHmac("sha256", "ops-secret")
    .update(`${ops.headers["X-LLMHub-Timestamp"]}.${ops.body}`)
    .digest("hex");
  assert.equal(ops.headers["X-LLMHub-Signature"], `sha256=${expected}`);
  assert.equal(finance.headers["X-LLMHub-Signature"], undefined);
  assert.equal(JSON.parse(ops.body).id, JSON.parse(finance.body).id);
  assert.equal(JSON.parse(ops.body).event, "upstream_exhaustion");

  const delivered = db.audit.filter((a) => a.action === "alert_delivered").map((a) => JSON.parse(a.afterJson).webhook);
  assert.deepEqual(delivered.sort(), ["finance", "ops"]);
});

test("fireAlert sends nothing when no webhook subscribes to the event", async () => {
  const { fireAlert } = await import("@/lib/alerts/notify");
  db.enterprise = {
    alert_webhooks: [{ id: "ops", url: "https://ops.test/hook", secret: "", events: ["upstream_exhaustion"] }],
  };
  await fireAlert("budget_threshold", "team crossed 80%");
  assert.equal(calls.length, 0);
  assert.equal(db.audit.length, 0);
});

test("the exhaustion alert names the provider's answer when the caller sees it too", async () => {
  const { alertUpstreamFailure } = await import("@/lib/alerts/notify");
  const { RouterError } = await import("@/lib/gateway/core");
  db.enterprise = {
    alert_webhooks: [{ id: "ops", url: "https://ops.test/hook", secret: "", events: ["upstream_exhaustion"] }],
  };
  const wait = { retryAt: Date.now() + 3_600_000, limited: true, kinds: [] as string[] };
  const messages = async (err: unknown) => {
    calls = [];
    await alertUpstreamFailure(err);
    return calls.map((call) => JSON.parse(call.body).message);
  };

  assert.deepEqual(await messages(new RouterError("router: every deployment is rate limited", "no_healthy", wait, "Quota exceeded.")), [
    "router: every deployment is rate limited; the provider answered: Quota exceeded.",
  ]);
  assert.deepEqual(await messages(new RouterError("router: every deployment is rate limited", "no_healthy", wait)), [
    "router: every deployment is rate limited",
  ]);
  assert.deepEqual(
    await messages(new RouterError("router: every deployment is rate limited", "no_healthy", { ...wait, kinds: ["codex"] }, "Quota exceeded.")),
    ["router: every deployment is rate limited"],
  );
});

test("deliverWebhook skips a queued job whose webhook was removed or unsubscribed", async () => {
  const { deliverWebhook } = await import("@/lib/alerts/notify");
  db.enterprise = {
    alert_webhooks: [{ id: "ops", url: "https://ops.test/hook", secret: "", events: ["upstream_exhaustion"] }],
  };
  await deliverWebhook({ id: "e1", webhookId: "gone", event: "upstream_exhaustion", message: "x" });
  await deliverWebhook({ id: "e2", webhookId: "ops", event: "budget_threshold", message: "x" });
  assert.equal(calls.length, 0);
});

test("deliverWebhook sends Slack and Teams payloads and signs the exact body", async () => {
  const { fireAlert } = await import("@/lib/alerts/notify");
  db.enterprise = {
    alert_webhooks: [
      { id: "slack", url: "https://hooks.slack.test/x", secret: "s", format: "slack", events: ["key_blocked"] },
      { id: "teams", url: "https://teams.test/x", secret: "", format: "teams", events: ["key_blocked"] },
      { id: "raw", url: "https://raw.test/x", secret: "", events: ["key_blocked"] },
    ],
  };

  await fireAlert("key_blocked", "key <!channel> & co was blocked by ops");

  const slack = calls.find((c) => c.url === "https://hooks.slack.test/x");
  const teams = calls.find((c) => c.url === "https://teams.test/x");
  const raw = calls.find((c) => c.url === "https://raw.test/x");
  assert.ok(slack && teams && raw);

  const slackBody = JSON.parse(slack.body);
  assert.equal(slackBody.text, "LLM Hub: API key blocked: key &lt;!channel&gt; &amp; co was blocked by ops");
  assert.deepEqual(slackBody.blocks[0], { type: "header", text: { type: "plain_text", text: "LLM Hub: API key blocked" } });
  assert.deepEqual(slackBody.blocks[1].text, {
    type: "plain_text",
    text: "key <!channel> & co was blocked by ops",
  });
  const expected = createHmac("sha256", "s")
    .update(`${slack.headers["X-LLMHub-Timestamp"]}.${slack.body}`)
    .digest("hex");
  assert.equal(slack.headers["X-LLMHub-Signature"], `sha256=${expected}`);

  const teamsBody = JSON.parse(teams.body);
  assert.equal(teamsBody.type, "message");
  const card = teamsBody.attachments[0];
  assert.equal(card.contentType, "application/vnd.microsoft.card.adaptive");
  assert.equal(card.content.type, "AdaptiveCard");
  assert.equal(card.content.body[0].text, "LLM Hub: API key blocked");
  assert.equal(card.content.body[1].text, "key <!channel> & co was blocked by ops");

  const rawBody = JSON.parse(raw.body);
  assert.deepEqual(Object.keys(rawBody).sort(), ["event", "id", "message", "source", "ts"]);
  assert.equal(rawBody.event, "key_blocked");
  assert.equal(rawBody.source, "llm-hub");
});

test("alertPiiBlocked names the key and entity types once per cooldown, never the content", async () => {
  const { alertPiiBlocked } = await import("@/lib/alerts/notify");
  db.enterprise = {
    alert_webhooks: [{ id: "sec", url: "https://sec.test/hook", secret: "", events: ["pii_blocked"] }],
  };
  const principal = {
    actor: "sk-hub-abcde",
    key: { token_id: "k1", key_alias: "billing-bot", key_name: "sk-hub-abcde" },
    teamId: "",
    orgId: "",
    userId: "",
    memberId: "",
    models: [],
    routeLimits: {},
    trace: { endpoint: "/v1/chat/completions", piiMode: "block", piiInput: new Set(), piiOutput: new Set() },
  } as unknown as Parameters<typeof alertPiiBlocked>[0];
  const start = 1_000_000;

  await alertPiiBlocked(principal, new Set(["PHONE_NUMBER", "EMAIL_ADDRESS"]), start);
  await alertPiiBlocked(principal, new Set(["EMAIL_ADDRESS"]), start + 60_000);
  assert.equal(calls.length, 1);
  assert.equal(
    JSON.parse(calls[0].body).message,
    "key billing-bot: request on /v1/chat/completions blocked by PII policy (EMAIL_ADDRESS, PHONE_NUMBER)",
  );

  await alertPiiBlocked(principal, new Set(["EMAIL_ADDRESS"]), start + 15 * 60_000);
  assert.equal(calls.length, 2);
});
