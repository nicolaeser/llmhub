import "server-only";
import db from "@/lib/db/prisma";
import { hasPerm, PERMISSIONS } from "@/lib/auth/permissions";
import { assertCompany, assertOwner, assertPlatform, audit, manager, orgFor, publisher } from "@/lib/integrations/guards";
import { ingestDocument } from "@/lib/integrations/ingest";
import { loadIntegrationPage } from "@/lib/integrations/page";
import { asJson, endpointData, endpointDraft, fail, parse, uniqueSlug, visibilityOf } from "@/lib/integrations/records";
import { canInstantiate } from "@/lib/integrations/scope";
import {
  blueprintVisibilitySchema,
  companyDraftSchema,
  endpointSelectionSchema,
  importSpecSchema,
  instantiateSchema,
  manualEndpointSchema,
} from "@/schemas/integrations";
import type { EndpointDraft, IntegrationPage } from "@/types/integrations";

async function companySlugTaken(orgId: string, slug: string): Promise<boolean> {
  return Boolean(await db.orm.public.CompanyIntegration.where({ orgId, slug }).select("id").first());
}

export async function importIntegration(raw: unknown): Promise<IntegrationPage> {
  const input = parse(importSpecSchema, raw);
  const ingested = ingestDocument(input.document);
  if (ingested.limitations.includes("document_not_object") || ingested.limitations.includes("document_not_json")) {
    fail("SPEC_INVALID");
  }
  if (input.target === "blueprint") {
    const session = await publisher();
    assertPlatform(session);
    const slug = await uniqueSlug(input.name || ingested.name || "integration", async (value) =>
      Boolean(await db.orm.public.IntegrationBlueprint.where({ slug: value }).select("id").first()),
    );
    const endpoints = ingested.endpoints.map((endpoint) => endpointData(endpoint, "global"));
    const created = await db.orm.public.IntegrationBlueprint.create({
      slug,
      name: input.name || ingested.name || slug,
      description: ingested.description,
      visibility: input.visibility ?? "internal",
      protocol: ingested.protocol,
      specKind: ingested.kind,
      spec: asJson({ kind: ingested.kind }),
      authMethods: asJson(ingested.authMethods),
      limitations: asJson(ingested.limitations),
      baseUrl: ingested.baseUrl,
      status: ingested.endpoints.length ? "configured" : "draft",
      createdById: session.user.id,
      ...(endpoints.length ? { endpoints: (relation) => relation.create(endpoints) } : {}),
    });
    if (input.audience?.length && (input.visibility ?? "internal") === "selected") {
      await db.orm.public.IntegrationAudience.createAndCount(input.audience.map((orgId) => ({ blueprintId: created.id, orgId })));
    }
    await audit(session, "integration.blueprint_import", created.id, { slug, limitations: ingested.limitations });
    return loadIntegrationPage();
  }
  const session = await manager();
  const orgId = orgFor(session, input.orgId);
  const slug = await uniqueSlug(input.name || ingested.name || "integration", (value) => companySlugTaken(orgId, value));
  const endpoints = ingested.endpoints.map((endpoint) => endpointData(endpoint, "local"));
  const created = await db.orm.public.CompanyIntegration.create({
    orgId,
    slug,
    name: input.name || ingested.name || slug,
    description: ingested.description,
    status: ingested.endpoints.length ? "configured" : "draft",
    createdById: session.user.id,
    ...(endpoints.length ? { endpoints: (relation) => relation.create(endpoints) } : {}),
  });
  await audit(session, "integration.company_import", created.id, { orgId, slug, limitations: ingested.limitations });
  return loadIntegrationPage();
}

export async function setBlueprintVisibility(raw: unknown): Promise<IntegrationPage> {
  const session = await publisher();
  assertPlatform(session);
  const input = parse(blueprintVisibilitySchema, raw);
  const before = await db.orm.public.IntegrationBlueprint.where({ id: input.id }).select("id").first();
  if (!before) fail("INTEGRATION_NOT_FOUND");
  await db.orm.public.IntegrationAudience.where({ blueprintId: input.id }).deleteAndCount();
  if (!(await db.orm.public.IntegrationBlueprint.where({ id: input.id }).update({ visibility: input.visibility }))) {
    fail("INTEGRATION_NOT_FOUND");
  }
  if (input.visibility === "selected" && input.audience.length) {
    await db.orm.public.IntegrationAudience.createAndCount(input.audience.map((orgId) => ({ blueprintId: input.id, orgId })));
  }
  await audit(session, "integration.visibility", input.id, { visibility: input.visibility, audience: input.audience });
  return loadIntegrationPage();
}

export async function createCompanyDraft(raw: unknown): Promise<IntegrationPage> {
  const session = await manager();
  const input = parse(companyDraftSchema, raw);
  const orgId = orgFor(session, input.orgId);
  const slug = await uniqueSlug(input.name, (value) => companySlugTaken(orgId, value));
  const created = await db.orm.public.CompanyIntegration.create({
    orgId,
    slug,
    name: input.name,
    description: input.description ?? "",
    createdById: session.user.id,
  });
  await audit(session, "integration.company_create", created.id, { orgId, slug });
  return loadIntegrationPage();
}

export async function instantiateBlueprint(raw: unknown): Promise<IntegrationPage> {
  const session = await manager();
  const input = parse(instantiateSchema, raw);
  const orgId = orgFor(session, input.orgId);
  const blueprint = await db.orm.public.IntegrationBlueprint.where({ id: input.blueprintId })
    .include("audiences")
    .include("endpoints")
    .include("tools", (tools) => tools.include("versions", (versions) => versions.orderBy((version) => version.version.desc()).limit(1)))
    .first();
  if (!blueprint) fail("INTEGRATION_NOT_FOUND");
  if (
    !canInstantiate(
      visibilityOf(blueprint.visibility),
      blueprint.audiences.map((item) => item.orgId),
      orgId,
    )
  ) {
    fail("FORBIDDEN");
  }
  const slug = await uniqueSlug(input.name || blueprint.slug, (value) => companySlugTaken(orgId, value));
  const endpoints = blueprint.endpoints.map((row) => endpointData({ ...endpointDraft(row), origin: "global" }, "global"));
  const created = await db.orm.public.CompanyIntegration.create({
    orgId,
    blueprintId: blueprint.id,
    slug,
    name: input.name || blueprint.name,
    description: blueprint.description,
    status: "configured",
    createdById: session.user.id,
    ...(endpoints.length ? { endpoints: (relation) => relation.create(endpoints) } : {}),
  });
  for (const tool of blueprint.tools) {
    const version = tool.versions[0];
    if (!version) continue;
    const toolSlug = await uniqueSlug(tool.slug, async (value) =>
      Boolean(await db.orm.public.ToolDefinition.where({ companyIntegrationId: created.id, slug: value }).select("id").first()),
    );
    await db.orm.public.ToolDefinition.create({
      companyIntegrationId: created.id,
      slug: toolSlug,
      name: tool.name,
      description: tool.description,
      inputSchema: asJson(tool.inputSchema),
      outputSchema: asJson(tool.outputSchema),
      status: "configured",
      kind: tool.kind,
      executionPolicy: asJson(tool.executionPolicy),
      createdById: session.user.id,
      versions: (relation) =>
        relation.create([
          {
            version: 1,
            status: "configured",
            graph: asJson(version.graph),
            inputSchema: asJson(version.inputSchema),
            outputSchema: asJson(version.outputSchema),
            policySnapshot: asJson(version.policySnapshot),
            createdById: session.user.id,
          },
        ]),
    });
  }
  await audit(session, "integration.instantiate", created.id, { orgId, blueprintId: blueprint.id });
  return loadIntegrationPage();
}

export async function addManualEndpoint(raw: unknown): Promise<IntegrationPage> {
  const session = await manager();
  const input = parse(manualEndpointSchema, raw);
  await assertOwner(session, input.owner, input.ownerId);
  const draft: EndpointDraft = {
    operationId: input.operationId,
    method: input.method,
    path: input.path,
    summary: input.summary ?? "",
    parameters: [],
    headers: {},
    requestSchema: {},
    responseSchema: {},
    authRequired: true,
    errors: [],
    rateLimit: null,
    sideEffect: input.sideEffect ?? (input.method === "GET" || input.method === "HEAD" ? "read" : "write"),
    enabled: input.enabled ?? false,
    origin: input.owner === "blueprint" ? "global" : "local",
    protocolExtras: {},
  };
  await db.orm.public.EndpointDefinition.create({
    ...endpointData(draft, draft.origin),
    ...(input.owner === "blueprint" ? { blueprintId: input.ownerId } : { companyIntegrationId: input.ownerId }),
  });
  await audit(session, "integration.endpoint_add", input.ownerId, { operationId: input.operationId });
  return loadIntegrationPage();
}

export async function setEndpointSelection(raw: unknown): Promise<IntegrationPage> {
  const session = await manager();
  const input = parse(endpointSelectionSchema, raw);
  const row = await db.orm.public.EndpointDefinition.where({ id: input.id })
    .include("blueprint", (blueprint) => blueprint.select("id"))
    .include("companyIntegration", (integration) => integration.select("orgId"))
    .first();
  if (!row) fail("INTEGRATION_NOT_FOUND");
  if (row.companyIntegration) assertCompany(session, row.companyIntegration.orgId);
  else {
    assertPlatform(session);
    if (!hasPerm(session.permissions, PERMISSIONS.INTEGRATIONS_PUBLISH)) fail("FORBIDDEN");
  }
  const updated = await db.orm.public.EndpointDefinition.where({ id: row.id }).update({
    enabled: input.enabled,
    ...(input.sideEffect ? { sideEffect: input.sideEffect } : {}),
    ...(row.companyIntegration && row.origin === "global" ? { origin: "override" } : {}),
  });
  if (!updated) fail("INTEGRATION_NOT_FOUND");
  return loadIntegrationPage();
}
