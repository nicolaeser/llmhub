import { recordedDb } from "./support/recorded-db";
import { settingTable } from "./support/setting-table";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { runAsPrincipal } from "@/lib/auth/delegation";
import type { AuthenticatedSession, Permission } from "@/types/auth";

recordedDb.base = { Setting: settingTable(new Map()) };
const audits = () => recordedDb.called("GatewayAuditLog", "create");

function operator(permissions: Permission[]): AuthenticatedSession {
  return {
    error: false,
    sessionId: "",
    user: { id: "u1", username: "ops", email: "ops@example.com" } as AuthenticatedSession["user"],
    isOwner: false,
    role: null,
    permissions,
    secondFactor: "MANAGEMENT_KEY",
    ipAddress: null,
    userAgent: null,
  };
}

test("the global PII policy is validated before it is stored", async () => {
  const { savePii } = await import("@/lib/settings/guardrail-policies");
  const manager = operator(["settings:manage"]);
  for (const invalid of [
    { enabled: true, mode: "redact", output: true, entities: [] },
    { enabled: true, mode: "mask", output: true, entities: Array.from({ length: 101 }, (_, i) => `E${i}`) },
    { enabled: true, mode: "mask", output: true, entities: ["x".repeat(65)] },
    null,
  ]) {
    await assert.rejects(runAsPrincipal(manager, () => savePii(invalid)), /VALIDATION/);
  }
  assert.equal(audits().length, 0);
  const saved = await runAsPrincipal(manager, () =>
    savePii({ enabled: true, mode: "block", output: false, entities: ["EMAIL_ADDRESS"] }),
  );
  assert.deepEqual(saved.pii, {
    enabled: true,
    mode: "block",
    output: false,
    entities: ["EMAIL_ADDRESS"],
    detector: "patterns",
    failure: "patterns",
  });
  assert.equal(audits().length, 1);
});

test("saving the global PII policy needs settings:manage", async () => {
  const { savePii } = await import("@/lib/settings/guardrail-policies");
  await assert.rejects(
    runAsPrincipal(operator(["settings:read"]), () =>
      savePii({ enabled: true, mode: "mask", output: true, entities: [] }),
    ),
    /FORBIDDEN/,
  );
});
