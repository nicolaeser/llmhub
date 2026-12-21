import "server-only";

import db from "@/lib/db/prisma";
import { isUniqueViolation } from "@/lib/db/errors";
import { atomic } from "@/lib/db/sql";
import { companyOf } from "@/lib/auth/scope";
import { endpointsOf } from "@/lib/integrations/execution";
import { assertCompany, assertPlatform, audit, manager, orgFor, publisher, reader } from "@/lib/integrations/guards";
import { loadIntegrationPage } from "@/lib/integrations/page";
import { evaluatePolicy } from "@/lib/integrations/policy";
import { asJson, fail, graphMentions, graphOf, parse, policyOf, rulesOf, strongest } from "@/lib/integrations/records";
import { slugify } from "@/lib/integrations/sanitize";
import { agentSchema, bindingSchema, policySaveSchema } from "@/schemas/integrations";
import type { EffectivePreview, IntegrationPage } from "@/types/integrations";

export async function savePolicy(raw: unknown): Promise<IntegrationPage> {
  const session = await publisher();
  const input = parse(policySaveSchema, raw);
  if (input.scope === "platform") assertPlatform(session);
  const orgId = input.orgId || companyOf(session) || null;
  if (orgId) assertCompany(session, orgId);
  if (input.companyIntegrationId) {
    const row = await db.orm.public.CompanyIntegration.where({ id: input.companyIntegrationId }).select("orgId").first();
    if (!row) fail("INTEGRATION_NOT_FOUND");
    assertCompany(session, row.orgId);
  }
  const data = {
    scope: input.scope,
    orgId: input.scope === "platform" ? null : orgId,
    blueprintId: input.blueprintId || null,
    companyIntegrationId: input.companyIntegrationId || null,
    toolId: input.toolId || null,
    agentId: input.agentId || null,
    rules: asJson(input.rules),
  };
  const savedId = input.id
    ? (await atomic.increment(db, "PermissionPolicy", { id: input.id }, { version: 1 }, data)) === 1
      ? input.id
      : fail("INTEGRATION_NOT_FOUND")
    : (await db.orm.public.PermissionPolicy.create(data)).id;
  await audit(session, "integration.policy_save", savedId, { scope: input.scope, rules: input.rules.length });
  return loadIntegrationPage();
}

export async function saveAgent(raw: unknown): Promise<IntegrationPage> {
  const session = await manager();
  const input = parse(agentSchema, raw);
  const orgId = orgFor(session, input.orgId);
  const slug = input.slug || slugify(input.name);
  if (input.id) {
    const existing = await db.orm.public.HubAgent.where({ id: input.id }).select("orgId").first();
    if (!existing) fail("INTEGRATION_NOT_FOUND");
    assertCompany(session, existing.orgId);
    if (existing.orgId !== orgId) fail("FORBIDDEN");
  }
  try {
    const saved = input.id
      ? await db.orm.public.HubAgent.where({ id: input.id }).update({ name: input.name, slug, description: input.description ?? "" })
      : await db.orm.public.HubAgent.create({
          orgId,
          slug,
          name: input.name,
          description: input.description ?? "",
          createdById: session.user.id,
        });
    if (!saved) fail("INTEGRATION_NOT_FOUND");
    if (saved.orgId !== orgId) fail("FORBIDDEN");
    await audit(session, "integration.agent_save", saved.id, { orgId, slug });
  } catch (err) {
    if (isUniqueViolation(err)) fail("NAME_EXISTS");
    throw err;
  }
  return loadIntegrationPage();
}

export async function saveBinding(raw: unknown): Promise<IntegrationPage> {
  const session = await publisher();
  const input = parse(bindingSchema, raw);
  const [agent, connection, tool] = await Promise.all([
    db.orm.public.HubAgent.where({ id: input.agentId }).first(),
    db.orm.public.Connection.where({ id: input.connectionId }).first(),
    db.orm.public.ToolDefinition.where({ id: input.toolId }).first(),
  ]);
  if (!agent || !connection || !tool) fail("INTEGRATION_NOT_FOUND");
  if (agent.orgId !== connection.orgId) fail("FORBIDDEN");
  assertCompany(session, agent.orgId);
  if (tool.status !== "published" && tool.publishedVersion === 0) fail("TOOL_NOT_PUBLISHED");
  if (tool.companyIntegrationId && tool.companyIntegrationId !== connection.companyIntegrationId) fail("FORBIDDEN");
  const saved = await db.orm.public.AgentBinding.upsert({
    conflictOn: { agentId: agent.id, connectionId: connection.id, toolId: tool.id } as never,
    create: {
      orgId: agent.orgId,
      agentId: agent.id,
      connectionId: connection.id,
      toolId: tool.id,
      policyId: input.policyId || null,
      status: input.status,
    },
    update: { policyId: input.policyId || null, status: input.status },
  });
  await audit(session, "integration.binding_save", saved.id, { agentId: agent.id, toolId: tool.id, status: input.status });
  return loadIntegrationPage();
}

export async function previewAccess(agentId: string, toolId: string): Promise<EffectivePreview> {
  const session = await reader();
  const agent = await db.orm.public.HubAgent.where({ id: agentId }).first();
  const tool = await db.orm.public.ToolDefinition.where({ id: toolId })
    .include("versions", (versions) => versions.orderBy((version) => version.version.desc()).limit(1))
    .first();
  if (!agent || !tool) fail("INTEGRATION_NOT_FOUND");
  assertCompany(session, agent.orgId);
  const layers = await db.orm.public.PermissionPolicy.where((policy, { fns }) =>
    fns.or(policy.agentId.eq(agent.id), policy.toolId.eq(tool.id), policy.orgId.eq(agent.orgId), policy.scope.eq("platform")),
  ).all();
  const rules = layers.flatMap((layer) => rulesOf(layer.rules));
  const version = tool.versions[0];
  const graph = version ? graphOf(version.graph) : { start: "", nodes: [] };
  const operation = graph.nodes.find((node) => node.type === "request")?.endpointId || tool.slug;
  const endpoints = await endpointsOf(tool.blueprintId, tool.companyIntegrationId);
  const mentioned = endpoints.filter((endpoint) => graphMentions(graph, endpoint.operationId));
  const decision = evaluatePolicy(rules, {
    tool: tool.slug,
    operation,
    sideEffect: strongest(mentioned.map((endpoint) => endpoint.sideEffect)),
    resource: operation,
    parameters: {},
    environment: policyOf(tool.executionPolicy).environment,
    now: new Date(),
  });
  return {
    agentId,
    toolId,
    decision,
    providerNote: "LLMHUB can only narrow the provider credential. It cannot grant an operation the external identity cannot perform.",
    layers: layers.map((layer) => ({ name: layer.scope, version: layer.version, rules: rulesOf(layer.rules).length })),
  };
}
