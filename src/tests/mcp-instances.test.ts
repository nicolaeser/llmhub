import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  instanceSlugFrom,
  instanceSlugValid,
  MCP_DEFAULT_INSTANCE_SLUG,
  MCP_INSTANCE_SLUG_MAX,
  uniqueInstanceSlug,
} from "@/lib/mcp/instance-slug";
import { instanceCount } from "@/lib/mcp/instance-count";
import { mcpInstanceCreateSchema, mcpInstanceSlugSchema } from "@/schemas/mcp-instances";
import type { InstanceServerRow } from "@/lib/mcp/instances";

test("instance slugs are lowercase words joined by single hyphens and never the reserved default", () => {
  for (const slug of ["pve-01", "a", "frankfurt-2", "x".repeat(MCP_INSTANCE_SLUG_MAX)]) assert.equal(instanceSlugValid(slug), true, slug);
  for (const slug of ["", "-pve", "pve-", "PVE", "pve_01", "pve 01", "pvé", "x".repeat(MCP_INSTANCE_SLUG_MAX + 1), MCP_DEFAULT_INSTANCE_SLUG]) {
    assert.equal(instanceSlugValid(slug), false, slug);
  }
});

test("slugs derive from display names and stay valid", () => {
  assert.equal(instanceSlugFrom("pve-01 Frankfurt"), "pve-01-frankfurt");
  assert.equal(instanceSlugFrom("Müller & Söhne GmbH"), "muller-sohne-gmbh");
  assert.equal(instanceSlugFrom("Straße"), "strasse");
  assert.equal(instanceSlugFrom("  --  "), "instance");
  assert.equal(instanceSlugFrom("Default"), "instance");
  const long = instanceSlugFrom(`${"a".repeat(39)} b`);
  assert.ok(instanceSlugValid(long));
  assert.ok(long.length <= MCP_INSTANCE_SLUG_MAX);
});

test("unique slugs append a counter within the length limit", () => {
  assert.equal(uniqueInstanceSlug("acme", []), "acme");
  assert.equal(uniqueInstanceSlug("acme", ["acme"]), "acme-2");
  assert.equal(uniqueInstanceSlug("acme", ["acme", "acme-2"]), "acme-3");
  const base = "x".repeat(MCP_INSTANCE_SLUG_MAX);
  const next = uniqueInstanceSlug(base, [base]);
  assert.equal(next.length, MCP_INSTANCE_SLUG_MAX);
  assert.ok(next.endsWith("-2"));
  assert.equal(uniqueInstanceSlug(MCP_DEFAULT_INSTANCE_SLUG, []), "instance");
});

test("the instance schema lowercases slugs and refuses the reserved one", () => {
  assert.equal(mcpInstanceSlugSchema.parse(" PVE-01 "), "pve-01");
  assert.equal(mcpInstanceSlugSchema.safeParse("default").success, false);
  const parsed = mcpInstanceCreateSchema.parse({ serverId: "srv", name: "pve-01", authType: "bearer", baseUrl: "pve.example.com/api/" });
  assert.equal(parsed.orgId, null);
  assert.equal(parsed.baseUrl, "https://pve.example.com/api");
  assert.equal(parsed.slug, undefined);
  assert.equal(mcpInstanceCreateSchema.safeParse({ serverId: "srv", name: "x", authType: "bearer", baseUrl: "ftp://pve" }).success, false);
});

test("instance counts hide other companies and count failing enabled instances", () => {
  const rows = [
    { orgId: null, enabled: true, lastError: "" },
    { orgId: null, enabled: true, lastError: "MCP_UNREACHABLE" },
    { orgId: "org-a", enabled: true, lastError: "MCP_TIMEOUT" },
    { orgId: "org-b", enabled: false, lastError: "MCP_TIMEOUT" },
  ];
  assert.deepEqual(instanceCount(rows, null, true), { total: 4, enabled: 3, failing: 2 });
  assert.deepEqual(instanceCount(rows, "org-a", true), { total: 3, enabled: 3, failing: 2 });
  assert.deepEqual(instanceCount(rows, "org-a", false), { total: 2, enabled: 2, failing: 1 });
});

const SEALED = ["sealed", "value"].join("-");

function serverRow(change: Partial<InstanceServerRow> = {}): InstanceServerRow {
  return {
    id: "srv",
    name: "Proxmox",
    url: "https://pve.example.com/api",
    kind: "remote",
    authType: "bearer",
    authHeader: "",
    authSecret: SEALED,
    internal: false,
    oauthGrant: "authorization_code",
    oauthClientId: "",
    oauthScopes: "",
    transport: "streamable_http",
    protocolVersion: "",
    credentialMode: "shared",
    credentialFallback: "none",
    oauthLogin: null,
    installations: [],
    userCredentials: [],
    ...change,
  };
}

function instance(id: string, orgId: string | null, change: Record<string, unknown> = {}) {
  return {
    id,
    orgId,
    name: id.toUpperCase(),
    slug: id,
    enabled: true,
    baseUrl: `https://${id}.example.com/api`,
    authType: "bearer",
    authHeader: "",
    authSecret: SEALED,
    oauthLogin: null,
    ...change,
  };
}

function personal(id: string, instanceKey: string) {
  return { id, instanceKey, authType: "bearer", authHeader: "", authSecret: SEALED, oauthLogin: null };
}

async function visible(row: InstanceServerRow, orgId: string) {
  const { visibleInstances } = await import("@/lib/mcp/instances");
  return visibleInstances(row, { orgId }).map((item) => ({
    slug: item.slug,
    scope: item.scope,
    credential: item.credential,
    url: item.record.url,
    installationId: item.record.installationId ?? null,
    credentialId: item.record.credentialId ?? null,
  }));
}

test("shared servers offer their own URL plus enabled platform instances, never company instances", async () => {
  const row = serverRow({
    installations: [instance("pve-02", null), instance("pve-01", null), instance("off", null, { enabled: false }), instance("acme", "org-a")],
  });
  assert.deepEqual(await visible(row, "org-a"), [
    { slug: "default", scope: "default", credential: "server", url: "https://pve.example.com/api", installationId: null, credentialId: null },
    {
      slug: "pve-01",
      scope: "platform",
      credential: "instance",
      url: "https://pve-01.example.com/api",
      installationId: "pve-01",
      credentialId: null,
    },
    {
      slug: "pve-02",
      scope: "platform",
      credential: "instance",
      url: "https://pve-02.example.com/api",
      installationId: "pve-02",
      credentialId: null,
    },
  ]);
});

test("company servers show the caller's company instances and platform instances only", async () => {
  const row = serverRow({
    credentialMode: "company",
    installations: [
      instance("acme", "org-a"),
      instance("acme-2", "org-a", { baseUrl: "" }),
      instance("other", "org-b"),
      instance("pve-01", null),
    ],
  });
  const forA = await visible(row, "org-a");
  assert.deepEqual(
    forA.map((item) => [item.slug, item.scope, item.url]),
    [
      ["pve-01", "platform", "https://pve-01.example.com/api"],
      ["acme", "company", "https://acme.example.com/api"],
      ["acme-2", "company", "https://pve.example.com/api"],
    ],
  );
  const forB = await visible(row, "org-b");
  assert.deepEqual(
    forB.map((item) => item.slug),
    ["pve-01", "other"],
  );
  assert.deepEqual(
    (await visible(row, "")).map((item) => item.slug),
    ["pve-01"],
  );
});

test("company instances without a usable credential are not offered", async () => {
  const row = serverRow({
    credentialMode: "company",
    installations: [instance("acme", "org-a", { authSecret: "" }), instance("acme-oauth", "org-a", { authType: "oauth" })],
  });
  assert.deepEqual(await visible(row, "org-a"), []);
});

test("one company instance resolves like the former company installation", async () => {
  const row = serverRow({ credentialMode: "company", installations: [instance("acme", "org-a", { baseUrl: "" })] });
  const [only] = await visible(row, "org-a");
  assert.deepEqual(only, {
    slug: "acme",
    scope: "company",
    credential: "instance",
    url: "https://pve.example.com/api",
    installationId: "acme",
    credentialId: null,
  });
  const { instanceConnection, visibleInstances } = await import("@/lib/mcp/instances");
  const connections = visibleInstances(row, { orgId: "org-a" });
  assert.equal(instanceConnection(connections)?.slug, "acme");
  assert.equal(instanceConnection(connections, "acme")?.slug, "acme");
  assert.equal(instanceConnection(connections, "default"), null);
});

test("personal mode uses each instance's own personal credential", async () => {
  const row = serverRow({
    credentialMode: "person",
    installations: [instance("pve-01", null), instance("pve-02", null)],
    userCredentials: [personal("cred-default", ""), personal("cred-1", "pve-01")],
  });
  assert.deepEqual(await visible(row, "org-a"), [
    {
      slug: "default",
      scope: "default",
      credential: "personal",
      url: "https://pve.example.com/api",
      installationId: null,
      credentialId: "cred-default",
    },
    {
      slug: "pve-01",
      scope: "platform",
      credential: "personal",
      url: "https://pve-01.example.com/api",
      installationId: null,
      credentialId: "cred-1",
    },
  ]);
});

test("personal mode with shared fallback uses platform instance credentials when no personal one exists", async () => {
  const row = serverRow({ credentialMode: "person", credentialFallback: "shared", installations: [instance("pve-01", null)] });
  assert.deepEqual(
    (await visible(row, "org-a")).map((item) => [item.slug, item.credential]),
    [
      ["default", "server"],
      ["pve-01", "instance"],
    ],
  );
});

test("personal mode with company fallback keeps the personal credential on the company's instance at the server URL", async () => {
  const row = serverRow({
    credentialMode: "person",
    credentialFallback: "company",
    installations: [instance("acme", "org-a", { baseUrl: "" })],
    userCredentials: [personal("cred-default", "")],
  });
  assert.deepEqual(await visible(row, "org-a"), [
    {
      slug: "acme",
      scope: "company",
      credential: "personal",
      url: "https://pve.example.com/api",
      installationId: null,
      credentialId: "cred-default",
    },
  ]);
  const withoutPersonal = serverRow({ ...row, userCredentials: [] });
  assert.deepEqual(
    (await visible(withoutPersonal, "org-a")).map((item) => [item.slug, item.credential]),
    [["acme", "instance"]],
  );
});

test("personal mode with company fallback never offers the server URL as its own instance", async () => {
  const row = serverRow({
    credentialMode: "person",
    credentialFallback: "company",
    installations: [instance("acme", "org-a", { authType: "oauth" })],
    userCredentials: [personal("cred-default", "")],
  });
  assert.deepEqual(await visible(serverRow({ ...row, installations: [] }), "org-a"), []);
  assert.deepEqual(await visible(row, ""), []);
  assert.deepEqual(await visible(row, "org-b"), []);
  const signedIn = serverRow({ ...row, userCredentials: [personal("cred-acme", "acme")] });
  assert.deepEqual(
    (await visible(signedIn, "org-a")).map((item) => [item.slug, item.scope, item.credential]),
    [["acme", "company", "personal"]],
  );
});

test("a personal credential for the server URL is never sent to another company host", async () => {
  const row = serverRow({
    credentialMode: "person",
    credentialFallback: "company",
    installations: [instance("acme", "org-a")],
    userCredentials: [personal("cred-default", "")],
  });
  assert.deepEqual(await visible(row, "org-a"), [
    { slug: "acme", scope: "company", credential: "instance", url: "https://acme.example.com/api", installationId: "acme", credentialId: null },
  ]);
});
