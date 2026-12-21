import { recordedDb } from "./support/recorded-db";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import { fileURLToPath } from "node:url";
import { NextRequest } from "next/server";
import { toCsv } from "@/lib/export/csv";
import { CHARGEBACK_COLUMNS } from "@/lib/usage/usage-stats";
import { conditionOn, equalities } from "./support/recorded-conditions";
import type { AuthenticatedSession, Permission } from "@/types/auth";

const root = fileURLToPath(new URL("../..", import.meta.url));
const route = path.join(root, "src/app/internal-api/usage/chargeback/route.ts");
const misplaced = path.join(root, "src/app/api/mgmt/usage/chargeback/route.ts");
const DAY_MS = 86_400_000;

const usageRow = {
  day: "2026-10-10",
  keyId: "k1",
  teamId: "t1",
  orgId: "o1",
  projectId: "p1",
  memberId: "",
  userId: "u1",
  model: "gpt",
  requests: 2,
  errors: 0,
  rateLimited: 0,
  latencyMs: BigInt(10),
  promptTokens: BigInt(10),
  completionTokens: BigInt(5),
  cacheReadTokens: BigInt(0),
  cacheWriteTokens: BigInt(0),
  cost: "1.5000000000",
  cacheSavings: "0.0000000000",
  purchaseCost: "1.0000000000",
};

recordedDb.base = {
  UsageDaily: { all: () => [usageRow] },
  Organization: { all: () => [{ id: "o1", alias: "Acme" }] },
  Team: { all: () => [{ id: "t1", alias: "IT" }] },
};

function principal(permissions: Permission[]): AuthenticatedSession {
  return {
    error: false,
    sessionId: "",
    user: { id: "u1", username: "finance", orgId: null } as AuthenticatedSession["user"],
    isOwner: false,
    role: null,
    permissions,
    secondFactor: "TOTP",
    ipAddress: null,
    userAgent: null,
  };
}

async function exportAs(permissions: Permission[], query: string): Promise<Response> {
  const { runAsPrincipal } = await import("@/lib/auth/delegation");
  const { GET } = await import("@/app/internal-api/usage/chargeback/route");
  recordedDb.reset();
  return runAsPrincipal(principal(permissions), () =>
    GET(new NextRequest(`http://hub.local/internal-api/usage/chargeback${query}`)),
  );
}

test("chargeback CSV lives under internal-api, not the management API", () => {
  assert.equal(existsSync(route), true);
  assert.equal(
    existsSync(misplaced),
    false,
    "chargeback must live under src/app/internal-api not src/app/api/mgmt",
  );
});

test("the chargeback export downloads the caller's filtered usage as a CSV attachment", async () => {
  const res = await exportAs(["spend:read"], "?days=7&teamId=t1");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/csv; charset=utf-8");
  assert.equal(res.headers.get("content-disposition"), 'attachment; filename="llmhub-chargeback.csv"');
  const [header, row] = (await res.text()).split("\n");
  assert.equal(header, CHARGEBACK_COLUMNS.join(","));
  assert.equal(row, "o1,Acme,t1,IT,p1,,,,k1,u1,gpt,1.5,10,5");
  const [query] = recordedDb.called("UsageDaily", "all");
  assert.deepEqual(equalities(query.where), [
    ["teamId", "t1"],
    ["userId", "u1"],
  ]);
  const since = conditionOn(query.where, "day", "gte")?.value;
  const windowMs = Date.now() - new Date(`${String(since)}T00:00:00Z`).getTime();
  assert.ok(windowMs >= 6 * DAY_MS && windowMs < 7 * DAY_MS, `${windowMs}`);
});

test("the chargeback export answers 403 without spend access and reads no usage", async () => {
  const res = await exportAs(["keys:read"], "");
  assert.equal(res.status, 403);
  assert.equal(res.headers.get("content-type"), "application/problem+json");
  assert.equal((await res.json()).code, "FORBIDDEN");
  assert.deepEqual(recordedDb.calls, []);
});

test("toCsv writes a chargeback row", () => {
  const csv = toCsv([
    {
      org_id: "o1",
      team_id: "t1",
      project_id: "p1",
      key_id: "k1",
      user_id: "u1",
      model: "gpt",
      spend: 1.5,
      prompt_tokens: 10,
      completion_tokens: 5,
    },
  ]);
  assert.match(
    csv,
    /^org_id,team_id,project_id,key_id,user_id,model,spend,prompt_tokens,completion_tokens\n/,
  );
  assert.match(csv, /o1,t1,p1,k1,u1,gpt,1\.5,10,5\n/);
});
