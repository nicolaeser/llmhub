import { recordedDb } from "./support/recorded-db";
import { sessionRow, signedIn } from "./support/console-session";
import assert from "node:assert/strict";
import { test, onTestFinished } from "bun:test";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/setup/[shell]/route";
import { purgeAuthRecords } from "@/lib/auth/cleanup";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { digest, seal } from "@/lib/crypto";
import { authenticateBearer } from "@/lib/gateway/access/principal";
import { GateError } from "@/lib/gateway/errors";
import { resetRequestWindows } from "@/lib/rate-limit/window";
import { isSetupTicket, SETUP_TICKET_PREFIX, type SetupPlan } from "@/lib/tool-setup/manifest";
import { createSetupTicket } from "@/lib/tool-setup/tickets";

function postSetup(shell: string, token?: string, ip = "198.51.100.10") {
  const headers: Record<string, string> = { "x-forwarded-for": ip };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  return POST(new NextRequest(`http://localhost:3000/api/setup/${shell}`, { method: "POST", headers }), {
    params: Promise.resolve({ shell }),
  });
}

test("missing or non-ticket bearer auth returns 401 before touching the database", async () => {
  resetRequestWindows();
  for (const token of [undefined, "", "sk-hub-1234", "sk-mgmt-1234", "lhs_"]) {
    recordedDb.reset({});
    const res = await postSetup("sh", token);
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = (await res.json()) as { code: string };
    assert.equal(body.code, "SETUP_TICKET_INVALID");
    assert.deepEqual(recordedDb.calls, []);
  }

  recordedDb.reset({});
  const badShell = await postSetup("bash", `${SETUP_TICKET_PREFIX}${"a".repeat(64)}`);
  assert.equal(badShell.status, 400);
  assert.equal(((await badShell.json()) as { code: string }).code, "INVALID_PARAMETER");
  assert.deepEqual(recordedDb.calls, []);
});

test("authenticateBearer rejects setup tickets before any database lookup", async () => {
  recordedDb.reset({});
  const token = `${SETUP_TICKET_PREFIX}${"b".repeat(64)}`;
  assert.equal(isSetupTicket(token), true);
  await assert.rejects(
    () => authenticateBearer(token),
    (err: unknown) => err instanceof GateError && err.status === 401 && err.code === "invalid_api_key",
  );
  assert.deepEqual(recordedDb.calls, []);
});

test("setup commands reject a configured host containing shell punctuation before storing a ticket", async () => {
  const previous = process.env.NEXT_PUBLIC_APP_URL;
  onTestFinished(() => {
    if (previous === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
    else process.env.NEXT_PUBLIC_APP_URL = previous;
  });
  process.env.NEXT_PUBLIC_APP_URL = "https://invalid'host.example.test";
  await signedIn();
  recordedDb.reset({ Session: { first: () => sessionRow([PERMISSIONS.KEYS_READ]) } });
  await assert.rejects(() => createSetupTicket({ tool: "claudeCode", mode: "llm", llm: { route: "api" } }), /INVALID_URL/);
  assert.deepEqual(recordedDb.called("SetupTicket", "create"), []);
});

test("createSetupTicket enforces permissions, validates tools and MCP access, seals payload, and audits without secrets", async () => {
  await signedIn();
  recordedDb.reset({ Session: { first: () => sessionRow([]) } });
  await assert.rejects(() => createSetupTicket({ tool: "claudeCode", mode: "llm", llm: { route: "api" } }), /FORBIDDEN/);
  assert.deepEqual(
    recordedDb.calls.filter((call) => call.model !== "Session"),
    [],
  );

  await signedIn();
  recordedDb.reset({ Session: { first: () => sessionRow([PERMISSIONS.KEYS_READ]) } });
  await assert.rejects(
    () => createSetupTicket({ tool: "aider", mode: "llm", llm: { route: "api" } }),
    /SETUP_TOOL_UNSUPPORTED/,
  );

  await signedIn();
  recordedDb.reset({ Session: { first: () => sessionRow([PERMISSIONS.KEYS_READ, PERMISSIONS.MCP_READ]) } });
  await assert.rejects(
    () =>
      createSetupTicket({
        tool: "claudeCode",
        mode: "combined",
        llm: { route: "api", apiKey: "sk-hub-secret" },
        mcp: { auth: "oauth", targets: [{ kind: "server", serverId: "srv-forbidden" }] },
      }),
    /FORBIDDEN/,
  );

  await signedIn();
  let storedRow: Record<string, unknown> | null = null;
  let auditRow: Record<string, unknown> | null = null;
  recordedDb.reset({
    Session: { first: () => sessionRow([PERMISSIONS.KEYS_READ]) },
    SetupTicket: {
      create: (call) => {
        storedRow = call.data as Record<string, unknown>;
        return { id: "ticket-1" };
      },
    },
    GatewayAuditLog: {
      create: (call) => {
        auditRow = call.data as Record<string, unknown>;
        return { id: "audit-1" };
      },
    },
  });

  const created = await createSetupTicket({
    tool: "claudeCode",
    mode: "llm",
    llm: { route: "subscription", apiKey: "sk-hub-super-secret", model: "claude-opus-5-5" },
  });

  assert.equal(isSetupTicket(created.ticket), true);
  assert.ok(created.commandSh.includes(`-X POST -H 'Authorization: Bearer ${created.ticket}'`));
  assert.match(created.commandSh, /umask 077 && dir=\$\(mktemp -d\)/);
  assert.match(created.commandSh, /\/api\/setup\/sh' -o "\$dir\/llmhub-setup-claudeCode\.sh"/);
  assert.doesNotMatch(created.commandSh, /\|/);
  assert.ok(created.commandPs1.includes(`Authorization = 'Bearer ${created.ticket}'`));
  assert.match(created.commandPs1, /Invoke-WebRequest -UseBasicParsing -Method Post -Uri '[^']+\/api\/setup\/ps1'/);
  assert.match(created.commandPs1, /-MaximumRedirection 0 -OutFile \$file -ErrorAction Stop; \$file$/);
  assert.doesNotMatch(created.commandPs1, /scriptblock|Invoke-Expression|\biex\b|[&|]/i);
  assert.match(created.scriptSh, /^#!\/usr\/bin\/env sh/);
  assert.match(created.scriptPs1, /\$PayloadB64 = '/);

  assert.ok(storedRow);
  const stored = storedRow as Record<string, unknown>;
  assert.equal(stored.tokenHash, digest(created.ticket));
  assert.equal(typeof stored.payload, "string");
  assert.ok(String(stored.payload).startsWith("enc1:"));
  assert.equal(String(stored.payload).includes("sk-hub-super-secret"), false);

  assert.ok(auditRow);
  const audit = auditRow as Record<string, unknown>;
  assert.equal(audit.action, "setup_ticket.create");
  assert.equal(String(audit.afterJson).includes("sk-hub-super-secret"), false);
  assert.equal(String(audit.afterJson).includes(created.ticket), false);
});

test("POST /api/setup/[shell] consumes a valid ticket once, rejects replays, expired tickets, and blocked users", async () => {
  resetRequestWindows();
  const ticket = `${SETUP_TICKET_PREFIX}${"c".repeat(64)}`;
  const plan: SetupPlan = {
    tool: "opencode",
    mode: "llm",
    llm: {
      route: "api",
      origin: "https://hub.example",
      apiKey: "sk-hub-once",
      model: "gpt-5",
      disableGatewayMcp: false,
    },
  };
  const sealed = seal(JSON.stringify(plan));
  let consumedAt: Date | null = null;

  recordedDb.reset({
    SetupTicket: {
      first: () => ({
        id: "t-1",
        userId: "u-1",
        payload: sealed,
        expiresAt: new Date(Date.now() + 60_000),
        consumedAt,
        user: { blocked: false, credentialsSuspendedAt: null },
      }),
      updateAndCount: () => {
        if (consumedAt) return 0;
        consumedAt = new Date();
        return 1;
      },
    },
  });

  const first = await postSetup("sh", ticket, "198.51.100.20");
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.equal(first.headers.get("x-content-type-options"), "nosniff");
  assert.equal(first.headers.get("referrer-policy"), "no-referrer");
  const script = await first.text();
  assert.match(script, /^#!\/usr\/bin\/env sh/);
  assert.match(script, /PAYLOAD_B64='/);

  const replay = await postSetup("sh", ticket, "198.51.100.20");
  assert.equal(replay.status, 401);
  assert.equal(replay.headers.get("cache-control"), "no-store");
  assert.equal(((await replay.json()) as { code: string }).code, "SETUP_TICKET_INVALID");

  recordedDb.reset({
    SetupTicket: {
      first: () => ({
        id: "t-2",
        userId: "u-1",
        payload: sealed,
        expiresAt: new Date(Date.now() - 1000),
        consumedAt: null,
        user: { blocked: false, credentialsSuspendedAt: null },
      }),
    },
  });
  const expired = await postSetup("ps1", ticket, "198.51.100.21");
  assert.equal(expired.status, 401);

  recordedDb.reset({
    SetupTicket: {
      first: () => ({
        id: "t-3",
        userId: "u-1",
        payload: sealed,
        expiresAt: new Date(Date.now() + 60_000),
        consumedAt: null,
        user: { blocked: true, credentialsSuspendedAt: null },
      }),
      updateAndCount: () => 1,
    },
  });
  const blocked = await postSetup("ps1", ticket, "198.51.100.22");
  assert.equal(blocked.status, 401);
});

test("POST /api/setup/[shell] rate limits excessive requests per IP bucket", async () => {
  resetRequestWindows();
  const ticket = `${SETUP_TICKET_PREFIX}${"d".repeat(64)}`;
  recordedDb.reset({ SetupTicket: { first: () => null } });
  let lastStatus = 0;
  for (let i = 0; i < 31; i += 1) {
    const res = await postSetup("sh", ticket, "198.51.100.99");
    lastStatus = res.status;
  }
  assert.equal(lastStatus, 429);
});

test("purgeAuthRecords deletes expired and consumed SetupTicket rows", async () => {
  recordedDb.reset({});
  await purgeAuthRecords(new Date("2026-12-07T12:00:00Z"));
  const setupDeletes = recordedDb.called("SetupTicket", "deleteAndCount");
  assert.equal(setupDeletes.length, 1);
});
