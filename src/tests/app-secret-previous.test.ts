import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { signSessionToken, verifySessionCookie } from "@/lib/auth/cookie";
import { mintTryBearer, verifyTryBearer } from "@/lib/gateway/access/try-bearer";
import { open, randomToken, reseal, resealText, seal } from "@/lib/crypto";
import { LoginJournal } from "@/lib/gateway/upstreams/login-journal";
import { mintMcpSession } from "@/lib/mcp/endpoint-session";
import { parseEnvironment } from "@/lib/env";
import { OLD_APP_SECRET, sealWith, sessionCookieWith, subkeyOf, withPreviousSecret } from "./support/previous-secret";

const SEALING_MODULES: Record<string, string> = {
  "lib/app-api/authorization.ts": "AppAuthorization.grant expires after ten minutes",
  "lib/auth/sso-sessions.ts": "SsoSession.refreshToken",
  "lib/auth/totp.ts": "UserTotp.secret",
  "lib/connect/links.ts": "ConnectLink.token",
  "lib/gateway/upstreams/credentials.ts": "ProviderLogin.tokens",
  "lib/gateway/upstreams/login-journal.ts": "login journal",
  "lib/gateway/upstreams/subscription-sign-in.ts": "sign-in tickets live in the browser for minutes",
  "lib/gateway/upstreams/vertex-credentials.ts": "ProviderConnection.apiKey",
  "lib/integrations/credentials.ts": "CredentialReference.sealedSecret",
  "lib/mcp/auth.ts": "McpOAuthLogin.tokens",
  "lib/mcp/catalog.ts": "McpInstallation.authSecret",
  "lib/mcp/docs-job.ts": "McpDocsCrawl.config",
  "lib/mcp/oauth.ts": "McpOAuthLogin.client",
  "lib/mcp/personal-credentials.ts": "McpUserCredential.authSecret",
  "lib/mcp/server-input.ts": "McpServer.authSecret",
  "lib/mcp/servers.ts": "McpServer.authSecret",
  "lib/providers/connections.ts": "ProviderConnection.apiKey",
  "lib/rag/sync/connections.ts": "KnowledgeConnection.sealedSecret",
  "lib/secrets/retired-recovery-keys.ts": "Setting.value",
  "lib/settings/enterprise.ts": "Setting.value",
  "lib/settings/sign-in.ts": "IdentityProvider.clientSecret",
  "lib/tool-setup/tickets.ts": "SetupTicket.payload expires after ten minutes",
};

test("APP_SECRET_PREVIOUS is an optional comma-separated list of full secrets", () => {
  const base = { NODE_ENV: "development", DATABASE_URL: "postgresql://db/x", APP_SECRET: "a".repeat(32) };
  assert.deepEqual(parseEnvironment(base).APP_SECRET_PREVIOUS, []);
  assert.deepEqual(parseEnvironment({ ...base, APP_SECRET_PREVIOUS: " " }).APP_SECRET_PREVIOUS, []);
  assert.deepEqual(parseEnvironment({ ...base, APP_SECRET_PREVIOUS: `${"b".repeat(32)}, ${"c".repeat(40)}` }).APP_SECRET_PREVIOUS, [
    "b".repeat(32),
    "c".repeat(40),
  ]);
  assert.throws(() => parseEnvironment({ ...base, APP_SECRET_PREVIOUS: "short" }), /APP_SECRET_PREVIOUS/);
});

test("a previous secret opens stored values and reseals them under the current one", async () => {
  const old = sealWith(OLD_APP_SECRET, "provider-key");
  assert.equal(open(old), "");
  assert.equal(reseal(old).state, "unreadable");
  const next = await withPreviousSecret(OLD_APP_SECRET, () => {
    assert.equal(open(old), "provider-key");
    return reseal(old);
  });
  assert.equal(next.state, "resealed");
  assert.equal(open(next.value), "provider-key");
  assert.deepEqual(reseal(next.value), { state: "current", value: next.value });
});

test("sealed values inside JSON text are replaced one by one", async () => {
  const kept = seal("current");
  const text = JSON.stringify({ a: sealWith(OLD_APP_SECRET, 'quote"d'), b: { c: kept }, d: "enc1:AAAA", e: "plain" });
  const next = await withPreviousSecret(OLD_APP_SECRET, () => resealText(text));
  const parsed = JSON.parse(next.value) as { a: string; b: { c: string }; d: string; e: string };
  assert.equal(open(parsed.a), 'quote"d');
  assert.equal(parsed.b.c, kept);
  assert.equal(parsed.d, "enc1:AAAA");
  assert.deepEqual([next.resealed, next.unreadable], [1, 1]);
});

test("sessions signed with a previous secret stay valid, while new cookies use the current one", async () => {
  const token = randomToken();
  const cookie = sessionCookieWith(OLD_APP_SECRET, token);
  assert.equal(await verifySessionCookie(cookie), null);
  await withPreviousSecret(OLD_APP_SECRET, async () => {
    assert.equal(await verifySessionCookie(cookie), token);
    assert.notEqual(await signSessionToken(token), cookie);
  });
});

test("a previous secret never grants access on its own", async () => {
  const minted = mintTryBearer("user_1");
  const payload = minted.slice("sk-hub-try.".length, minted.lastIndexOf("."));
  const forged = createHmac("sha256", subkeyOf(OLD_APP_SECRET, "signing").toString("hex")).update(`try-bearer:${payload}`).digest("base64url");
  await withPreviousSecret(OLD_APP_SECRET, () => {
    assert.deepEqual(verifyTryBearer(minted), { userId: "user_1" });
    assert.equal(verifyTryBearer(`sk-hub-try.${payload}.${forged}`), null);
  });
  assert.match(mintMcpSession("owner", "/mcp", "2025-11-25", {}), /^mcs1\./);
});

test("the login journal is sealed again without losing an entry", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "llmhub-journal-reseal-"));
  try {
    const session = { tokens: { access: "a", refresh: "r", accountId: "acct", residency: "" }, expiresAt: 5, account: "dev", plan: "pro" };
    const folder = path.join(dir, "prov_1");
    await mkdir(folder);
    for (const stamp of [1_000, 2_000, 3_000]) {
      const name = `${String(stamp).padStart(13, "0")}-${"f".repeat(16)}.login`;
      const entry = JSON.stringify({ providerId: "prov_1", kind: "codex", refreshedAt: stamp, session });
      await writeFile(path.join(folder, name), sealWith(OLD_APP_SECRET, entry));
    }
    const journal = new LoginJournal(dir);
    assert.equal(await journal.latest("prov_1"), null);
    assert.deepEqual(await withPreviousSecret(OLD_APP_SECRET, () => journal.reseal()), { resealed: 3, unreadable: 0 });
    const names = (await readdir(folder)).sort();
    assert.deepEqual(
      names.map((name) => Number(name.slice(0, 13))),
      [1_000, 2_000, 3_000],
    );
    for (const name of names) assert.notEqual(open(await readFile(path.join(folder, name), "utf8")), "");
    assert.equal((await journal.latest("prov_1"))?.refreshedAt, 3_000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("every module that seals a value is covered by the re-encryption or is short-lived", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const sealing = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file) && !file.startsWith("tests/") && !file.startsWith("generated/") && file !== "lib/crypto.ts")
    .filter((file) => /import \{[^}]*\bseal\b[^}]*\} from "@\/lib\/crypto"/.test(readFileSync(path.join(root, file), "utf8")))
    .sort();
  assert.deepEqual(sealing, Object.keys(SEALING_MODULES).sort());
  const columns = readFileSync(path.join(root, "lib/secrets/sealed-columns.ts"), "utf8");
  for (const place of Object.values(SEALING_MODULES)) {
    if (/^\w+\.\w+$/.test(place)) assert.ok(columns.includes(`name: "${place}"`), place);
  }
});
