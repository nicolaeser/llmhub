import { recordedDb } from "./support/recorded-db";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { NobleCryptoPlugin, ScureBase32Plugin, TOTP } from "otplib";
import { digest, keyedDigest, open, seal } from "@/lib/crypto";
import { RECOVERY_CODE_COUNT, newRecoveryCodes, normalizeRecoveryCode, recoveryCodeHash } from "@/lib/auth/recovery-codes";
import { matchTotp, newTotpSecret, openTotpSecret, sealTotpSecret, totpEnrollment } from "@/lib/auth/totp";
import { enablePendingTotp, pendingEnrollmentSecret } from "@/lib/auth/totp-enrollment";
import db from "@/lib/db/prisma";

const generator = new TOTP({
  period: 30,
  digits: 6,
  algorithm: "sha256",
  crypto: new NobleCryptoPlugin(),
  base32: new ScureBase32Plugin(),
});

test("TOTP accepts a current code once and rejects replays", async () => {
  const secret = newTotpSecret();
  const credential = openTotpSecret("user-a", sealTotpSecret("user-a", secret));
  const epoch = 1_800_000_000;
  const code = await generator.generate({ secret, epoch });
  const step = await matchTotp(credential, code, null, epoch);
  assert.equal(typeof step, "number");
  assert.equal(await matchTotp(credential, code, step, epoch), null);
  assert.equal(await matchTotp(credential, "12345", null, epoch), null);
  assert.equal(await matchTotp(credential, "abcdef", null, epoch), null);
});

test("TOTP tolerates one step of clock drift but not more", async () => {
  const secret = newTotpSecret();
  const credential = openTotpSecret("user-a", sealTotpSecret("user-a", secret));
  const epoch = 1_800_000_000;
  const previous = await generator.generate({ secret, epoch: epoch - 30 });
  const stale = await generator.generate({ secret, epoch: epoch - 120 });
  assert.notEqual(await matchTotp(credential, previous, null, epoch), null);
  assert.equal(await matchTotp(credential, stale, null, epoch), null);
});

test("sealed TOTP secrets are bound to their user", () => {
  const secret = newTotpSecret();
  const sealed = sealTotpSecret("user-a", secret);
  assert.doesNotMatch(sealed, new RegExp(secret));
  assert.deepEqual(openTotpSecret("user-a", sealed), { secret, algorithm: "sha256" });
  assert.throws(() => openTotpSecret("user-a", seal(`v3:user-a:${secret}`)), /TWO_FACTOR_CHANGED/);
  assert.throws(() => openTotpSecret("user-b", sealed), /TWO_FACTOR_CHANGED/);
});

test("new authenticator URIs use SHA-256 with a 32-byte seed and six digits", async () => {
  const secret = newTotpSecret();
  assert.equal(new ScureBase32Plugin().decode(secret).length, 32);
  const { uri, qrDataUrl } = await totpEnrollment("demo@example.test", secret);
  const params = new URL(uri).searchParams;
  assert.equal(params.get("secret"), secret);
  assert.equal(params.get("algorithm"), "SHA256");
  assert.equal(params.get("digits") ?? "6", "6");
  assert.equal(params.get("period") ?? "30", "30");
  assert.match(qrDataUrl, /^data:image\/png/);
});

test("sealed TOTP versions select exactly one algorithm for existing, pending and new credentials", async () => {
  const base32 = new ScureBase32Plugin();
  const seed = base32.encode(Buffer.from("12345678901234567890123456789012"));
  const oldSeed = base32.encode(Buffer.from("12345678901234567890"));
  const legacy = openTotpSecret("u", seal(`v1:u:${oldSeed}`));
  const current = openTotpSecret("u", sealTotpSecret("u", seed));
  assert.equal(await matchTotp(legacy, "287082", null, 59), 1);
  assert.equal(await matchTotp(legacy, "287082", 1, 59), null);
  assert.equal(await matchTotp(current, "119246", null, 59), 1);
  assert.equal(await matchTotp(openTotpSecret("u", seal(`v1:u:${seed}`)), "119246", null, 59), null);
  assert.equal(await matchTotp(openTotpSecret("u", sealTotpSecret("u", oldSeed)), "287082", null, 59), null);
  assert.throws(() => openTotpSecret("other", seal(`v1:u:${oldSeed}`)), /TWO_FACTOR_CHANGED/);
});

test("a pending legacy TOTP can finish enrollment and keeps its algorithm and replay counter", async () => {
  const seed = new ScureBase32Plugin().encode(Buffer.from("12345678901234567890"));
  const pendingSecret = seal(`v1:u:${seed}`);
  recordedDb.reset({
    UserTotp: {
      first: () => ({ pendingSecret, pendingAt: new Date(), enabledAt: null }),
      updateAndCount: () => 1,
    },
  });
  const pending = await pendingEnrollmentSecret("u");
  const step = await matchTotp(openTotpSecret("u", pending), "287082", null, 59);
  assert.ok(step !== null);
  assert.equal(await enablePendingTotp(db, "u", pending, step, []), true);
  const updated = recordedDb.called("UserTotp", "updateAndCount")[0]!;
  assert.deepEqual(updated.where, [{ userId: "u", pendingSecret, enabledAt: null }]);
  const row = updated.data as { secret: string; lastTimeStep: number; pendingSecret: null };
  assert.equal(row.pendingSecret, null);
  assert.equal(row.secret, pendingSecret);
  assert.equal(row.lastTimeStep, 1);
  const credential = openTotpSecret("u", row.secret);
  assert.equal(await matchTotp(credential, "287082", row.lastTimeStep, 59), null);
  assert.equal(await matchTotp(credential, "359152", row.lastTimeStep, 60), 2);
});

test("sealed secrets reject tampering", () => {
  const sealed = seal("value");
  assert.notEqual(sealed, "value");
  assert.equal(open(sealed), "value");
  const tampered = `${sealed.slice(0, -2)}${sealed.at(-2) === "A" ? "B" : "A"}${sealed.at(-1)}`;
  assert.equal(open(tampered), "");
});

test("recovery codes are unique, normalized, and stored as keyed hashes", () => {
  const { codes, hashes } = newRecoveryCodes();
  assert.equal(codes.length, RECOVERY_CODE_COUNT);
  assert.equal(new Set(codes).size, RECOVERY_CODE_COUNT);
  for (const code of codes) assert.match(code, /^[0-9a-f]{8}-[0-9a-f]{8}$/);
  assert.equal(hashes[0], recoveryCodeHash(codes[0]));
  assert.notEqual(hashes[0], digest(codes[0]));
  assert.equal(keyedDigest("recovery-code", codes[0]), hashes[0]);
  assert.equal(normalizeRecoveryCode(` ${codes[0].toUpperCase().replace("-", " ")} `), codes[0]);
  assert.equal(normalizeRecoveryCode("not-a-code"), null);
});
