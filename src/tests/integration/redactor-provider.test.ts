import assert from "node:assert/strict";
import { test, afterAll } from "bun:test";
import db from "@/lib/db/prisma";
import { REDACTOR_ALIAS, REDACTOR_DEPLOYMENT_ID, REDACTOR_PROVIDER_ID, syncRedactorProvider } from "@/lib/bootstrap/redactor-provider";
import { hiddenFrom } from "@/lib/gateway/routing/route-pool";
import { loadGroup } from "@/lib/gateway/routing/runtime";
import { assertModelRoles, featureModelChoices } from "@/lib/models/aliases";
import { closeDatabase } from "./support/database";

afterAll(closeDatabase);

test("LLMHUB_REDACTOR_URL keeps one internal-only pii-tracer route and switches it off when unset", async () => {
  const before = {
    provider: await db.orm.public.ProviderConnection.where({ id: REDACTOR_PROVIDER_ID }).first(),
    group: await db.orm.public.ModelGroup.where({ alias: REDACTOR_ALIAS }).first(),
    deployment: await db.orm.public.Deployment.where({ id: REDACTOR_DEPLOYMENT_ID }).first(),
  };
  try {
    await syncRedactorProvider("http://redactor.test:8080");
    await syncRedactorProvider("http://redactor.test:9090");
    const provider = await db.orm.public.ProviderConnection.where({ id: REDACTOR_PROVIDER_ID }).firstOrThrow();
    assert.deepEqual(
      [provider.kind, provider.baseUrl, provider.internal, provider.enabled],
      ["openai_compat", "http://redactor.test:9090", true, true],
    );
    assert.equal((await db.orm.public.Deployment.where({ groupAlias: REDACTOR_ALIAS, providerId: REDACTOR_PROVIDER_ID }).all()).length, 1);

    const group = await loadGroup(REDACTOR_ALIAS);
    assert.equal(hiddenFrom("api", group.mapped), true);
    assert.equal(hiddenFrom("internal", group.mapped), false);
    const choice = (await featureModelChoices()).find((model) => model.alias === REDACTOR_ALIAS);
    assert.deepEqual([choice?.role, choice?.internal], ["redaction", true]);
    await assertModelRoles([{ alias: REDACTOR_ALIAS, role: "redaction" }]);

    await syncRedactorProvider(undefined);
    assert.equal((await db.orm.public.ProviderConnection.where({ id: REDACTOR_PROVIDER_ID }).firstOrThrow()).enabled, false);
  } finally {
    if (before.deployment) {
      const { groupAlias, kind, baseUrl, model, providerId } = before.deployment;
      await db.orm.public.Deployment.where({ id: REDACTOR_DEPLOYMENT_ID }).update({ groupAlias, kind, baseUrl, model, providerId });
    } else {
      await db.orm.public.Deployment.where({ id: REDACTOR_DEPLOYMENT_ID }).deleteAndCount();
    }
    if (!before.group) await db.orm.public.ModelGroup.where({ alias: REDACTOR_ALIAS }).deleteAndCount();
    if (before.provider) {
      const { kind, baseUrl, internal, enabled } = before.provider;
      await db.orm.public.ProviderConnection.where({ id: REDACTOR_PROVIDER_ID }).update({ kind, baseUrl, internal, enabled });
    } else {
      await db.orm.public.ProviderConnection.where({ id: REDACTOR_PROVIDER_ID }).deleteAndCount();
    }
  }
});
