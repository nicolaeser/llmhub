import { recordedDb } from "./support/recorded-db";
import assert from "node:assert/strict";
import { test } from "bun:test";

delete process.env.SMTP_URL;

test("report delivery sends nothing and claims nothing while mail is disabled", async () => {
  const { runUsageReports } = await import("@/lib/reports/usage-report");
  assert.equal(await runUsageReports(new Date("2026-10-07T12:00:00Z")), 0);
  assert.deepEqual(recordedDb.calls, []);
});
