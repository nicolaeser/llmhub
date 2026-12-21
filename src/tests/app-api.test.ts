import { recordedDb } from "./support/recorded-db";
import { whereValue } from "./support/recorded-where";
import { setRequest } from "./support/next-headers-stub";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SESSION_COOKIE, signSessionToken } from "@/lib/auth/cookie";
import { getSession } from "@/lib/auth/session";
import { digest } from "@/lib/crypto";
import { GateError } from "@/lib/gateway/errors";
import { authenticateBearer } from "@/lib/gateway/access/principal";
import { mintTryBearer } from "@/lib/gateway/access/try-bearer";
import { ApiProblem } from "@/lib/http/problem";
import { authenticateManagementKey } from "@/lib/management/auth";
import { APP_API_CATALOG } from "@/lib/app-api/catalog";
import { normalizeMobileApp } from "@/lib/settings/enterprise";
import type { AppRouteMeta } from "@/types/app-api";
import type { Permission } from "@/types/auth";

type Handler = (
  req: Request,
  ctx: { params: Promise<Record<string, string>> },
) => Promise<Response>;

const appRoot = fileURLToPath(new URL("../app/api/app", import.meta.url));
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const PUBLIC = new Set([
  "v1/instance",
  "v1/auth/password",
  "v1/auth/second-factor",
  "v1/auth/enrollment/start",
  "v1/auth/enrollment/confirm",
  "v1/auth/password-change",
  "v1/auth/cancel",
  "v1/auth/token",
  "v1/auth/forgot-password",
  "v1/auth/register",
  "v1/auth/sso/discover",
]);
const SELF_SERVICE = new Set([
  "v1/session",
  "v1/session/workspace",
  "v1/auth/sign-out",
  "v1/auth/sso/recheck",
  "v1/usage/tabs",
  "v1/embed-widgets",
  "v1/embed-widgets/[id]",
  "v1/embed-widgets/[id]/rotate",
  "v1/embed-widgets/[id]/enabled",
  "v1/updates",
  "v1/account/security",
  "v1/account/password",
  "v1/account/totp/enrollment",
  "v1/account/totp/enrollment/confirm",
  "v1/account/totp/replacement",
  "v1/account/totp/replacement/confirm",
  "v1/account/recovery-codes",
  "v1/account/sessions/[id]",
  "v1/account/sessions/revoke-others",
  "v1/account/passkeys/[id]",
  "v1/account/passkeys/[id]/remove",
  "v1/account/credentials/restore",
  "v1/account/management-keys",
  "v1/account/management-keys/[id]",
  "v1/notifications",
  "v1/notifications/read",
  "v1/notifications/[id]",
  "v1/notifications/preferences",
  "v1/notifications/mute",
  "v1/devices/current",
  "v1/[...path]",
  "v1/search",
  "v1/live",
  "v1/connected-apps",
  "v1/connected-apps/[id]",
]);
const CATCH_ALL = "v1/[...path]";
const VALID_BODIES: Record<string, string> = {
  "PUT v1/keys/[id]/mcp-access": JSON.stringify({ servers: [] }),
  "PUT v1/mcp-tokens/[id]/mcp-access": JSON.stringify({ servers: [] }),
};
const OPEN_BODIES = new Set(["POST v1/playground/chat"]);
const PARAM_VALUES: Record<string, string> = {
  holder: "keys",
  scope: "org",
  key: "viewer",
  sha256: "a".repeat(64),
};

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return entry.name === "route.ts" ? [full] : [];
  });
}

async function routes() {
  const loaded = [];
  for (const file of walk(appRoot).sort()) {
    const key = path
      .relative(appRoot, path.dirname(file))
      .split(path.sep)
      .join("/");
    const mod = (await import(pathToFileURL(file).href)) as Record<
      string,
      unknown
    >;
    for (const method of METHODS) {
      if (typeof mod[method] === "function")
        loaded.push({ key, file, method, handler: mod[method] as Handler });
    }
  }
  return loaded;
}

function call(
  route: { key: string; method: string; handler: Handler },
  headers: Record<string, string>,
  body = "{}",
  search = "",
) {
  const sample = (name: string) => PARAM_VALUES[name] ?? "x1";
  const url = `http://localhost:3000/api/app/${route.key.replace(/\[(?:\.\.\.)?([^\]]+)\]/g, (_, name: string) => sample(name))}${search}`;
  const params: Record<string, string | string[]> = {};
  for (const match of route.key.matchAll(/\[(\.\.\.)?([^\]]+)\]/g)) {
    params[match[2]!] = match[1] ? [sample(match[2]!)] : sample(match[2]!);
  }
  const sendsBody = route.method !== "GET" && route.method !== "DELETE";
  return route.handler(
    new Request(url, {
      method: route.method,
      headers: { "content-type": "application/json", ...headers },
      ...(sendsBody ? { body } : {}),
    }),
    { params: Promise.resolve(params as Record<string, string>) },
  );
}

function metaOf(route: { handler: Handler }): AppRouteMeta | undefined {
  return (route.handler as Handler & { meta?: AppRouteMeta }).meta;
}

function catalogPath(key: string) {
  return `/${key.replace(/^v1\//, "").replace(/\[(?:\.\.\.)?([^\]]+)\]/g, "{$1}")}`;
}

function appToken() {
  return `lhapp_${randomBytes(32).toString("hex")}`;
}

function appRow(
  granted: readonly Permission[],
  options: {
    isOwner?: boolean;
    workspaceOrgId?: string | null;
    factor?: string;
    orgId?: string | null;
  } = {},
) {
  return {
    id: "as1",
    kind: "app",
    expiresAt: new Date(Date.now() + 3_600_000),
    lastActive: new Date(),
    createdAt: new Date(),
    secondFactor: options.factor ?? "TOTP",
    ipAddress: null,
    userAgent: null,
    deviceName: "Pixel",
    platform: "android",
    workspaceOrgId: options.workspaceOrgId ?? null,
    sso: null,
    user: {
      id: "u1",
      username: "member",
      email: "member@example.test",
      blocked: false,
      isOwner: options.isOwner ?? false,
      emergencyAccess: false,
      externalId: null,
      identities: [],
      orgId: options.orgId ?? null,
      roleId: "r1",
      role: {
        id: "r1",
        templateKey: null,
        name: "Custom",
        permissions: [...granted],
      },
    },
  };
}

function signedInWith(token: string, row: ReturnType<typeof appRow>) {
  recordedDb.reset({
    Session: {
      first: (call) => {
        if (whereValue(call.where, "id") === row.id) return row;
        return whereValue(call.where, "tokenHash") === digest(token) && whereValue(call.where, "kind") === "app" ? row : null;
      },
    },
  });
}

function touched() {
  return [...new Set(recordedDb.calls.map((entry) => entry.model))].sort();
}

async function problem(res: Response) {
  assert.equal(res.headers.get("content-type"), "application/problem+json");
  assert.equal(res.headers.get("cache-control"), "no-store");
  return (await res.json()) as {
    code: string;
    errors?: { pointer?: string; parameter?: string }[];
  };
}

test("every protected app route answers a console cookie with a bearer challenge and touches no data", async () => {
  const cookie = await signSessionToken("a".repeat(64));
  const all = (await routes()).filter((route) => !PUBLIC.has(route.key));
  assert.ok(all.length >= 15);
  for (const route of all) {
    setRequest({ cookies: { [SESSION_COOKIE]: cookie } });
    recordedDb.reset({
      Session: { first: () => appRow(["keys:read"]) },
    });
    const res = await call(route, { cookie: `${SESSION_COOKIE}=${cookie}` });
    const label = `${route.method} ${route.key}`;
    assert.equal(res.status, 401, label);
    assert.equal(
      res.headers.get("www-authenticate"),
      'Bearer realm="llmhub-app"',
      label,
    );
    assert.equal((await problem(res)).code, "UNAUTHORIZED", label);
    assert.deepEqual(recordedDb.calls, [], label);
  }
});

test("app route sources never read cookies or the console session", () => {
  for (const file of walk(appRoot)) {
    assert.doesNotMatch(
      readFileSync(file, "utf8"),
      /\b(?:getSession|requireSession|requireAuth|cookies)\b|next\/headers/,
      file,
    );
  }
});

test("management keys, virtual keys, try-bearers, and malformed tokens are refused before any lookup", async () => {
  const foreign = [
    `sk-mgmt-${"b".repeat(64)}`,
    `sk-hub-${"c".repeat(64)}`,
    mintTryBearer("u1"),
    "lhapp_short",
    "plain",
  ];
  const all = (await routes()).filter((route) => !PUBLIC.has(route.key));
  for (const token of foreign) {
    for (const route of all) {
      setRequest();
      recordedDb.reset({});
      const res = await call(route, { authorization: `Bearer ${token}` });
      const label = `${route.method} ${route.key} ${token.slice(0, 8)}`;
      assert.equal(res.status, 401, label);
      assert.equal((await problem(res)).code, "UNAUTHORIZED", label);
      assert.deepEqual(recordedDb.calls, [], label);
    }
  }
});

test("the app session token is refused on the gateway and management mounts before any lookup", async () => {
  const token = appToken();
  recordedDb.reset({});
  await assert.rejects(
    authenticateBearer(token),
    (err: unknown) => err instanceof GateError && err.status === 401,
  );
  assert.deepEqual(recordedDb.calls, []);
  const req = new Request("http://hub.local/api/mgmt/me", {
    headers: { authorization: `Bearer ${token}` },
  });
  await assert.rejects(
    authenticateManagementKey(req),
    (err: unknown) =>
      err instanceof ApiProblem && err.code === "INVALID_API_KEY",
  );
  assert.deepEqual(recordedDb.calls, []);
  const { GET: me } = await import("@/app/api/mgmt/me/route");
  const res = await me(req, { params: Promise.resolve({}) });
  assert.equal(res.status, 401);
  assert.deepEqual(recordedDb.calls, []);
});

test("session lookups are bound to their kind on both entry points", async () => {
  const token = appToken();
  signedInWith(token, appRow(["keys:read"]));
  const { GET } = await import("@/app/api/app/v1/keys/options/route");
  await GET(
    new Request("http://localhost:3000/api/app/v1/keys/options", {
      headers: { authorization: `Bearer ${token}` },
    }),
    {
      params: Promise.resolve({}),
    },
  );
  assert.deepEqual(
    recordedDb.called("Session", "first").map((entry) => entry.where),
    [[{ tokenHash: digest(token), kind: "app" }]],
  );

  const webToken = "d".repeat(64);
  setRequest({
    cookies: { [SESSION_COOKIE]: await signSessionToken(webToken) },
  });
  recordedDb.reset({});
  assert.equal((await getSession()).error, true);
  assert.deepEqual(
    recordedDb.called("Session", "first").map((entry) => entry.where),
    [[{ tokenHash: digest(webToken), kind: "web" }]],
  );
});

test("a signed-in app principal without the permission is refused before any data access", async () => {
  const token = appToken();
  const all = (await routes()).filter(
    (route) => !PUBLIC.has(route.key) && !SELF_SERVICE.has(route.key),
  );
  for (const route of all) {
    setRequest();
    signedInWith(token, appRow([]));
    const label = `${route.method} ${route.key}`;
    const res = await call(
      route,
      { authorization: `Bearer ${token}` },
      VALID_BODIES[label],
    );
    assert.equal(res.status, 403, label);
    assert.match(
      (await problem(res)).code,
      /^(FORBIDDEN|PLATFORM_ONLY)$/,
      label,
    );
    assert.deepEqual(touched(), ["Session", "Setting"], label);
  }
});

test("bodies, queries, and path parameters are validated strictly before the service runs", async () => {
  const token = appToken();
  const { POST } = await import("@/app/api/app/v1/keys/route");
  signedInWith(token, appRow(["keys:read", "keys:manage"]));
  const res = await POST(
    new Request("http://localhost:3000/api/app/v1/keys", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ alias: "ci", bogus: true }),
    }),
    { params: Promise.resolve({}) },
  );
  assert.equal(res.status, 422);
  const body = await problem(res);
  assert.equal(body.code, "VALIDATION");
  assert.deepEqual(
    body.errors?.map((entry) => entry.pointer),
    ["#/bogus"],
  );
  assert.deepEqual(touched(), ["Session", "Setting"]);

  const { GET } = await import("@/app/api/app/v1/keys/route");
  signedInWith(token, appRow(["keys:read"]));
  const query = await GET(
    new Request("http://localhost:3000/api/app/v1/keys?page=2", {
      headers: { authorization: `Bearer ${token}` },
    }),
    { params: Promise.resolve({}) },
  );
  assert.equal(query.status, 400);
  assert.equal((await problem(query)).code, "INVALID_PARAMETER");

  const { GET: budget } =
    await import("@/app/api/app/v1/budgets/[holder]/[id]/route");
  signedInWith(token, appRow(["budgets:manage"]));
  const unknown = await budget(
    new Request("http://localhost:3000/api/app/v1/budgets/galaxies/x1", {
      headers: { authorization: `Bearer ${token}` },
    }),
    { params: Promise.resolve({ holder: "galaxies", id: "x1" }) },
  );
  assert.equal(unknown.status, 404);
  assert.deepEqual(touched(), ["Session", "Setting"]);

  signedInWith(token, appRow(["keys:manage"]));
  const json = await POST(
    new Request("http://localhost:3000/api/app/v1/keys", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "text/plain",
      },
      body: "alias=ci",
    }),
    { params: Promise.resolve({}) },
  );
  assert.equal(json.status, 415);
});

test("success answers use the data envelope and are never cached", async () => {
  const token = appToken();
  setRequest();
  signedInWith(token, appRow(["keys:read", "spend:read"]));
  const { GET } = await import("@/app/api/app/v1/session/route");
  const res = await GET(
    new Request("http://localhost:3000/api/app/v1/session", {
      headers: { authorization: `Bearer ${token}` },
    }),
    {
      params: Promise.resolve({}),
    },
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("set-cookie"), null);
  const { data } = (await res.json()) as { data: Record<string, unknown> };
  assert.deepEqual(data.permissions, ["keys:read", "spend:read"]);
  assert.deepEqual(data.nav, [
    "overview",
    "keys",
    "usage",
    "logs",
    "developer",
  ]);
  assert.equal(data.companyScoped, false);
  assert.equal(data.workspaceOrgId, null);
  assert.equal((data.session as { platform: string }).platform, "android");
  assert.equal(data.sso, null);
  assert.equal(JSON.stringify(data).includes(token), false);

  recordedDb.reset({});
  const { GET: instance } = await import("@/app/api/app/v1/instance/route");
  const meta = await instance(
    new Request("http://localhost:3000/api/app/v1/instance"),
  );
  assert.equal(meta.status, 200);
  assert.equal(meta.headers.get("cache-control"), "no-store");
  const described = (
    (await meta.json()) as {
      data: { product: string; appAccess: boolean; api: { revision: number } };
    }
  ).data;
  assert.equal(described.product, "llmhub");
  assert.equal(described.appAccess, true);
  assert.equal(described.api.revision, 14);
  assert.deepEqual(touched(), ["IdentityProvider", "Setting"]);
});

test("switching the mobile app off refuses every route except the instance description", async () => {
  const token = appToken();
  const enterprise = JSON.stringify({ mobile_app: { enabled: false } });
  const disabled = (row: ReturnType<typeof appRow>) =>
    recordedDb.reset({
      Setting: { first: () => ({ key: "enterprise", value: enterprise }) },
      Session: { first: () => row },
    });
  disabled(appRow(["keys:read"]));
  const { GET } = await import("@/app/api/app/v1/keys/route");
  const keys = await GET(
    new Request("http://localhost:3000/api/app/v1/keys", {
      headers: { authorization: `Bearer ${token}` },
    }),
    {
      params: Promise.resolve({}),
    },
  );
  assert.equal(keys.status, 403);
  assert.equal((await problem(keys)).code, "APP_ACCESS_DISABLED");
  assert.deepEqual(touched(), ["Setting"]);

  disabled(appRow([]));
  const { POST } = await import("@/app/api/app/v1/auth/password/route");
  const signIn = await POST(
    new Request("http://localhost:3000/api/app/v1/auth/password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "a@example.test", password: "x" }),
    }),
  );
  assert.equal((await problem(signIn)).code, "APP_ACCESS_DISABLED");

  disabled(appRow([]));
  const { GET: instance } = await import("@/app/api/app/v1/instance/route");
  const meta = await instance(
    new Request("http://localhost:3000/api/app/v1/instance"),
  );
  assert.equal(
    ((await meta.json()) as { data: { appAccess: boolean } }).data.appAccess,
    false,
  );
});

test("an SSO app session past its re-check answers SSO_RECHECK with a bearer challenge", async () => {
  const token = appToken();
  const row = {
    ...appRow(["keys:read"], { factor: "SSO" }),
    createdAt: new Date(Date.now() - 2 * 86_400_000),
  };
  signedInWith(token, row);
  const { GET } = await import("@/app/api/app/v1/session/route");
  const res = await GET(
    new Request("http://localhost:3000/api/app/v1/session", {
      headers: { authorization: `Bearer ${token}` },
    }),
    {
      params: Promise.resolve({}),
    },
  );
  assert.equal(res.status, 401);
  assert.equal(
    res.headers.get("www-authenticate"),
    'Bearer realm="llmhub-app"',
  );
  assert.equal((await problem(res)).code, "SSO_RECHECK");
});

test("the owner's workspace comes from the app session row and only for the owner", async () => {
  const token = appToken();
  const org = "orgabcdef12";
  for (const [isOwner, expected] of [
    [true, org],
    [false, null],
  ] as const) {
    signedInWith(
      token,
      appRow(["tenancy:read"], { isOwner, workspaceOrgId: org }),
    );
    recordedDb.handlers.Organization = {
      first: () => ({ id: org, alias: "acme" }),
      all: () => [{ id: org, alias: "acme" }],
    };
    const { GET } = await import("@/app/api/app/v1/session/route");
    const res = await GET(
      new Request("http://localhost:3000/api/app/v1/session", {
        headers: { authorization: `Bearer ${token}` },
      }),
      {
        params: Promise.resolve({}),
      },
    );
    const { data } = (await res.json()) as {
      data: { workspaceOrgId: string | null; companyScoped: boolean };
    };
    assert.equal(data.workspaceOrgId, expected, String(isOwner));
    assert.equal(data.companyScoped, expected !== null, String(isOwner));
  }
});

test("every app route handler is described by exactly one catalog entry and every entry has a handler", async () => {
  const all = (await routes()).filter((route) => route.key !== CATCH_ALL);
  const listed = new Map(
    APP_API_CATALOG.map((entry) => [`${entry.method} ${entry.path}`, entry]),
  );
  assert.equal(
    listed.size,
    APP_API_CATALOG.length,
    "duplicate catalog entries",
  );
  const served = new Set<string>();
  for (const route of all) {
    const id = `${route.method} ${catalogPath(route.key)}`;
    const meta = metaOf(route);
    assert.ok(meta, `${id} is not built with appRoute or publicAppRoute`);
    const entry = listed.get(id);
    assert.ok(entry, `${id} is missing from the catalog`);
    assert.deepEqual(
      {
        public: meta.public,
        permission: meta.permission,
        platformOnly: meta.platformOnly,
        stepUp: meta.stepUp,
      },
      {
        public: entry.public,
        permission: entry.permission,
        platformOnly: entry.platformOnly,
        stepUp: entry.stepUp,
      },
      id,
    );
    assert.equal(meta.public, PUBLIC.has(route.key), id);
    if (meta.stepUp)
      assert.equal(
        meta.body,
        "json",
        `${id} carries a step-up code, so it needs a JSON body`,
      );
    if (route.method === "DELETE")
      assert.equal(
        meta.stepUp,
        false,
        `${id}: step-up never travels in a DELETE`,
      );
    assert.ok(entry.summary.length > 10, id);
    served.add(id);
  }
  assert.deepEqual(
    [...listed.keys()].filter((id) => !served.has(id)),
    [],
  );
});

test("every JSON body is a strict object: an unknown field answers 422 with a pointer before the service runs", async () => {
  const token = appToken();
  const all = (await routes()).filter(
    (route) => !PUBLIC.has(route.key) && metaOf(route)?.body === "json",
  );
  assert.ok(all.length > 80);
  for (const route of all) {
    setRequest();
    signedInWith(token, appRow([], { isOwner: true }));
    const label = `${route.method} ${route.key}`;
    const res = await call(
      route,
      { authorization: `Bearer ${token}` },
      JSON.stringify({ bogusField: 1 }),
    );
    assert.equal(res.status, 422, label);
    const body = await problem(res);
    assert.equal(body.code, "VALIDATION", label);
    const pointers = (body.errors ?? []).map((entry) => entry.pointer);
    assert.ok(pointers.length > 0, label);
    if (!OPEN_BODIES.has(label))
      assert.ok(
        pointers.includes("#/bogusField"),
        `${label}: ${pointers.join(", ")}`,
      );
    assert.deepEqual(touched(), ["Session", "Setting"], label);
  }
});

test("every app route refuses an unknown query parameter and a non-object body before the service runs", async () => {
  const token = appToken();
  const all = (await routes()).filter((route) => !PUBLIC.has(route.key));
  for (const route of all) {
    setRequest();
    signedInWith(token, appRow([], { isOwner: true }));
    const label = `${route.method} ${route.key}`;
    const res = await call(
      route,
      { authorization: `Bearer ${token}` },
      VALID_BODIES[label] ?? "{}",
      "?bogusParam=1",
    );
    assert.equal(res.status, 400, label);
    assert.equal((await problem(res)).code, "INVALID_PARAMETER", label);
    assert.deepEqual(touched(), ["Session", "Setting"], label);
  }
  for (const route of all.filter((entry) => metaOf(entry)?.body === "json")) {
    signedInWith(token, appRow([], { isOwner: true }));
    const label = `${route.method} ${route.key}`;
    const res = await call(route, { authorization: `Bearer ${token}` }, "[1]");
    assert.equal(res.status, 422, label);
    assert.deepEqual(touched(), ["Session", "Setting"], label);
  }
});

test("upload routes take multipart bodies only", async () => {
  const token = appToken();
  const uploads = (await routes()).filter(
    (route) => metaOf(route)?.body === "multipart",
  );
  assert.deepEqual(
    uploads.map((route) => `${route.method} ${route.key}`).sort(),
    [
      "POST v1/chat/attachments",
      "POST v1/knowledge/[id]/files",
      "POST v1/mcp-servers/builds",
      "POST v1/mcp-servers/drafts",
    ],
  );
  for (const route of uploads) {
    setRequest();
    signedInWith(token, appRow([], { isOwner: true }));
    const res = await call(
      route,
      { authorization: `Bearer ${token}` },
      JSON.stringify({ file: "x" }),
    );
    assert.equal(res.status, 415, route.key);
    assert.equal(
      (await problem(res)).code,
      "UNSUPPORTED_MEDIA_TYPE",
      route.key,
    );
    assert.deepEqual(touched(), ["Session", "Setting"], route.key);
  }
});

test("a route that opts into private caching keeps a private Cache-Control of a successful answer only", async () => {
  const { appRoute } = await import("@/lib/app-api/http");
  const token = appToken();
  const cases = [
    { cache: "private", status: 200, sent: "private, max-age=86400", kept: "private, max-age=86400" },
    { cache: "private", status: 206, sent: "private, max-age=60", kept: "private, max-age=60" },
    { cache: "private", status: 200, sent: null, kept: "no-store" },
    { cache: "private", status: 200, sent: "public, max-age=86400", kept: "no-store" },
    { cache: "private", status: 404, sent: "private, max-age=86400", kept: "no-store" },
    { cache: undefined, status: 200, sent: "private, max-age=86400", kept: "no-store" },
  ] as const;
  for (const entry of cases) {
    setRequest();
    signedInWith(token, appRow([]));
    const route = appRoute({ permission: null, cache: entry.cache }, async () =>
      new Response("bytes", {
        status: entry.status,
        headers: entry.sent ? { "cache-control": entry.sent } : {},
      }),
    );
    const res = await route(
      new Request("http://localhost:3000/api/app/v1/example", {
        headers: { authorization: `Bearer ${token}` },
      }),
      { params: Promise.resolve({}) },
    );
    const label = `${entry.cache} ${entry.status} ${entry.sent}`;
    assert.equal(res.status, entry.status, label);
    assert.equal(res.headers.get("cache-control"), entry.kept, label);
  }

  setRequest();
  signedInWith(token, appRow([]));
  const failing = appRoute({ permission: null, cache: "private" }, async () => {
    throw new ApiProblem("NOT_FOUND");
  });
  const refused = await failing(
    new Request("http://localhost:3000/api/app/v1/example", {
      headers: { authorization: `Bearer ${token}` },
    }),
    { params: Promise.resolve({}) },
  );
  assert.equal(refused.status, 404);
  assert.equal((await problem(refused)).code, "NOT_FOUND");

  setRequest();
  recordedDb.reset({});
  const anonymous = await failing(new Request("http://localhost:3000/api/app/v1/example"), {
    params: Promise.resolve({}),
  });
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get("cache-control"), "no-store");
});

test("mobile app settings normalize to their defaults and keep the lock delay in range", () => {
  assert.deepEqual(normalizeMobileApp(undefined), {
    enabled: true,
    push: false,
    background_verification: false,
    expo_access_token: "",
    allowed_role_ids: null,
    push_detail: "full",
    require_app_lock: false,
    lock_after_seconds: 300,
  });
  const set = normalizeMobileApp({
    allowed_role_ids: ["r1", "r1", 7],
    push_detail: "minimal",
    lock_after_seconds: 5,
  });
  assert.deepEqual(
    [set.allowed_role_ids, set.push_detail, set.lock_after_seconds],
    [["r1"], "minimal", 60],
  );
  assert.equal(
    normalizeMobileApp({ lock_after_seconds: 99_999, push_detail: "loud" })
      .lock_after_seconds,
    3600,
  );
  assert.equal(normalizeMobileApp({ push_detail: "loud" }).push_detail, "full");
});

test("conditional permission rules depend on the platform or company view of the caller", async () => {
  const token = appToken();
  const all = await routes();
  const find = (method: string, key: string) => {
    const route = all.find(
      (entry) => entry.method === method && entry.key === key,
    );
    assert.ok(route, `${method} ${key}`);
    return route;
  };
  const rules = find("GET", "v1/keys/[id]/mcp-access");
  const installs = find("PUT", "v1/mcp-servers/[id]/installations/[companyId]");
  const install = JSON.stringify({ enabled: true, authType: "none" });

  setRequest();
  signedInWith(token, appRow(["mcp:install"]));
  const platformInstaller = await call(rules, {
    authorization: `Bearer ${token}`,
  });
  assert.deepEqual(
    [platformInstaller.status, (await problem(platformInstaller)).code],
    [403, "FORBIDDEN"],
  );
  assert.deepEqual(touched(), ["Session", "Setting"]);

  signedInWith(token, appRow(["mcp:install"], { orgId: "orgabcdef12" }));
  await call(rules, { authorization: `Bearer ${token}` });
  assert.ok(
    touched().length > 2,
    "a company-scoped installer passes the route gate and reaches the service",
  );

  signedInWith(token, appRow(["settings:read"]));
  const reader = await call(
    installs,
    { authorization: `Bearer ${token}` },
    install,
  );
  assert.deepEqual(
    [reader.status, (await problem(reader)).code],
    [403, "FORBIDDEN"],
  );
  assert.deepEqual(touched(), ["Session", "Setting"]);

  signedInWith(token, appRow(["mcp:manage"]));
  await call(installs, { authorization: `Bearer ${token}` }, install);
  assert.ok(
    touched().length > 2,
    "a platform MCP manager passes the installer gate",
  );
});

test("cooldown resets and embed widgets keep the console's platform and embed rules", async () => {
  const token = appToken();
  const all = await routes();
  const find = (method: string, key: string) => {
    const route = all.find((entry) => entry.method === method && entry.key === key);
    assert.ok(route, `${method} ${key}`);
    return route;
  };
  const reset = find("POST", "v1/providers/health/cooldowns/reset");
  const widgets = find("GET", "v1/embed-widgets");
  const target = JSON.stringify({ id: "dep1", scope: "endpoint" });

  setRequest();
  signedInWith(token, appRow(["providers:manage"], { orgId: "orgabcdef12" }));
  const company = await call(reset, { authorization: `Bearer ${token}` }, target);
  assert.equal(company.status, 403);
  assert.match((await problem(company)).code, /^(FORBIDDEN|PLATFORM_ONLY)$/);
  assert.deepEqual(touched(), ["Session", "Setting"]);

  signedInWith(token, appRow(["providers:manage"]));
  const unknown = await call(reset, { authorization: `Bearer ${token}` }, target);
  assert.deepEqual([unknown.status, (await problem(unknown)).code], [404, "NOT_FOUND"]);
  assert.ok(touched().includes("Deployment"), "a platform manager reaches the reset service");

  signedInWith(token, appRow([]));
  const outsider = await call(widgets, { authorization: `Bearer ${token}` });
  assert.deepEqual([outsider.status, (await problem(outsider)).code], [403, "FORBIDDEN"]);
  assert.deepEqual(touched(), ["Session", "Setting"]);

  signedInWith(token, appRow(["settings:manage"]));
  const overseer = await call(widgets, { authorization: `Bearer ${token}` });
  assert.equal(overseer.status, 200);
  assert.ok(touched().includes("EmbedWidget"), "a platform settings manager lists embed widgets");
});

test("a role outside the allowed list is refused on every route except sign-out, and owners are always allowed", async () => {
  const token = appToken();
  const enterprise = JSON.stringify({
    mobile_app: {
      enabled: true,
      allowed_role_ids: ["r-allowed"],
      require_app_lock: true,
      lock_after_seconds: 120,
    },
  });
  const configured = (row: ReturnType<typeof appRow>) =>
    recordedDb.reset({
      Setting: { first: () => ({ key: "enterprise", value: enterprise }) },
      Session: {
        first: (call) =>
          whereValue(call.where, "id") === row.id ||
          (whereValue(call.where, "tokenHash") === digest(token) && whereValue(call.where, "kind") === "app")
            ? row
            : null,
        deleteAndCount: () => 1,
      },
    });
  const { GET: keys } = await import("@/app/api/app/v1/keys/route");
  const request = () =>
    new Request("http://localhost:3000/api/app/v1/keys", {
      headers: { authorization: `Bearer ${token}` },
    });
  setRequest();
  configured(appRow(["keys:read"]));
  const refused = await keys(request(), { params: Promise.resolve({}) });
  assert.equal(refused.status, 403);
  assert.equal((await problem(refused)).code, "APP_NOT_ALLOWED");
  assert.deepEqual(touched(), ["Session", "Setting"]);

  configured(appRow(["keys:read"]));
  const { POST: signOut } =
    await import("@/app/api/app/v1/auth/sign-out/route");
  const out = await signOut(
    new Request("http://localhost:3000/api/app/v1/auth/sign-out", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: "{}",
    }),
    { params: Promise.resolve({}) },
  );
  assert.equal(out.status, 204);

  configured(appRow([], { isOwner: true }));
  const { GET: session } = await import("@/app/api/app/v1/session/route");
  const owner = await session(
    new Request("http://localhost:3000/api/app/v1/session", {
      headers: { authorization: `Bearer ${token}` },
    }),
    {
      params: Promise.resolve({}),
    },
  );
  assert.equal(owner.status, 200);
  const { data } = (await owner.json()) as { data: { policy: unknown } };
  assert.deepEqual(data.policy, {
    requireAppLock: true,
    lockAfterSeconds: 120,
    pushDetail: "full",
  });
});

test("the instance description lists every capability key the app reads", async () => {
  recordedDb.reset({});
  const { GET: instance } = await import("@/app/api/app/v1/instance/route");
  const meta = await instance(
    new Request("http://localhost:3000/api/app/v1/instance"),
  );
  const { data } = (await meta.json()) as {
    data: { capabilities: Record<string, boolean>; api: { revision: number } };
  };
  assert.deepEqual(Object.keys(data.capabilities).sort(), [
    "chat",
    "connect",
    "connectPurge",
    "cooldownReset",
    "digest",
    "embedWidgets",
    "jevSource",
    "kickoffDiagnostics",
    "live",
    "mcpBuildBudgets",
    "mcpBuilds",
    "mcpHostedVerify",
    "mcpInstanceToolRefresh",
    "mcpInstances",
    "media",
    "notificationSettings",
    "policy",
    "push",
    "search",
    "totpEnrollment",
  ]);
  assert.deepEqual(
    [
      data.capabilities.connect,
      data.capabilities.connectPurge,
      data.capabilities.policy,
      data.capabilities.search,
      data.capabilities.digest,
      data.capabilities.notificationSettings,
      data.capabilities.mcpInstances,
      data.capabilities.mcpBuilds,
      data.capabilities.mcpBuildBudgets,
      data.capabilities.mcpInstanceToolRefresh,
      data.capabilities.mcpHostedVerify,
      data.capabilities.jevSource,
      data.capabilities.chat,
      data.capabilities.totpEnrollment,
      data.capabilities.cooldownReset,
      data.capabilities.kickoffDiagnostics,
      data.capabilities.embedWidgets,
      data.capabilities.media,
    ],
    [true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true],
  );
});
