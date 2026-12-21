import assert from "node:assert/strict";
import { test } from "bun:test";
import { recordedDb } from "./support/recorded-db";

let settingsFail = false;

function unavailableSettings() {
  throw new Error("settings unavailable");
}

recordedDb.base = {
  Setting: new Proxy({}, { get: () => (settingsFail ? unavailableSettings : undefined) }),
};

function generatedObjectPurges() {
  return recordedDb.called("StoredObject", "all").filter((call) => JSON.stringify(call.where).includes('"response","video"'));
}

test("the sweep purges generated objects with the configured retention", async () => {
  const { runMaintenanceSweep } = await import("@/worker/jobs");
  recordedDb.reset();
  settingsFail = false;
  await runMaintenanceSweep(new Date("2026-10-12T12:00:00Z"));
  assert.equal(generatedObjectPurges().length, 1);
});

test("the sweep deletes no stored objects when settings cannot be loaded", async () => {
  const { runMaintenanceSweep } = await import("@/worker/jobs");
  recordedDb.reset();
  settingsFail = true;
  await runMaintenanceSweep(new Date("2026-10-12T12:00:00Z"));
  assert.deepEqual(generatedObjectPurges(), []);
  for (const model of ["RequestLog", "RequestLogContent", "SpendEvent", "GatewayAuditLog"]) {
    assert.deepEqual(
      recordedDb.calls.filter((call) => call.model === model && call.method.startsWith("delete")),
      [],
      model,
    );
  }
});
