import { recordedDb, type DbCall } from "./support/recorded-db";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { runAsPrincipal } from "@/lib/auth/delegation";
import type { AuthenticatedSession, Permission } from "@/types/auth";

const manager: AuthenticatedSession = {
  error: false,
  sessionId: "s1",
  user: { id: "u-self", username: "operator", email: "operator@example.com", orgId: null } as AuthenticatedSession["user"],
  isOwner: false,
  role: null,
  permissions: ["models:read", "models:manage"] satisfies Permission[],
  secondFactor: "TOTP",
  ipAddress: null,
  userAgent: null,
  workspaceOrgId: null,
};

function presetRow(providerIds: string[]) {
  return {
    id: "tpl-1",
    name: "EU only",
    description: "",
    models: [],
    patterns: [],
    providerIds,
    regions: ["eu"],
    zdrOnly: false,
    noTrainingOnly: false,
    maxRetentionDays: null,
    keys: 2,
  };
}

function wantedIds(call: DbCall): string[] {
  return (call.where[0] as { args: [string[]] }).args[0];
}

function handlers(stored: string[], existing: string[]) {
  let current = stored;
  return {
    ModelTemplate: {
      first: () => presetRow(current),
      update: (call: DbCall) => {
        current = (call.data as { providerIds: string[] }).providerIds;
        return { id: "tpl-1" };
      },
    },
    ProviderConnection: {
      all: (call: DbCall) =>
        wantedIds(call)
          .filter((id) => existing.includes(id))
          .map((id) => ({ id })),
    },
  };
}

const draft = { id: "tpl-1", name: "EU only", description: "", regions: ["eu"] };

test("saving a preset keeps provider ids it already stores even after those providers were removed", async () => {
  const { updateTemplate } = await import("@/lib/models/templates");
  recordedDb.reset(handlers(["gone", "live"], ["live"]));
  const kept = await runAsPrincipal(manager, () => updateTemplate({ ...draft, providerIds: ["gone", "live"] }));
  assert.deepEqual(kept.template.providerIds, ["gone", "live"]);
  assert.equal(recordedDb.called("ProviderConnection", "all").length, 0);

  recordedDb.reset(handlers(["gone"], ["live"]));
  const added = await runAsPrincipal(manager, () => updateTemplate({ ...draft, providerIds: ["gone", "live"] }));
  assert.deepEqual(added.template.providerIds, ["gone", "live"]);
  assert.deepEqual(wantedIds(recordedDb.called("ProviderConnection", "all")[0]!), ["live"]);
});

test("saving a preset still rejects provider ids that are new and unknown", async () => {
  const { createTemplate, updateTemplate } = await import("@/lib/models/templates");
  recordedDb.reset(handlers(["gone"], ["live"]));
  await assert.rejects(
    runAsPrincipal(manager, () => updateTemplate({ ...draft, providerIds: ["gone", "typo"] })),
    /NOT_FOUND/,
  );
  assert.equal(recordedDb.called("ModelTemplate", "update").length, 0);

  recordedDb.reset(handlers([], ["live"]));
  await assert.rejects(
    runAsPrincipal(manager, () => createTemplate({ name: "EU only", providerIds: ["gone"] })),
    /NOT_FOUND/,
  );
  assert.equal(recordedDb.called("ModelTemplate", "create").length, 0);
});
