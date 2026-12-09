import { loadKeysPage, patchKey, revokeKey } from "@/lib/keys/manage";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { managementRoute, notFound, readBody, respond } from "@/lib/management/http";
import { requireApiKeyKind } from "@/lib/management/keys";
import { serializeApiKey } from "@/lib/management/serialize";
import { apiKeyUpdateSchema } from "@/schemas/management";

export const dynamic = "force-dynamic";

export const GET = managementRoute<{ id: string }>(PERMISSIONS.KEYS_READ, async ({ params }) => {
  const key = (await loadKeysPage()).keys.find((row) => row.token_id === params.id);
  if (!key) throw notFound("key");
  return respond(serializeApiKey(key));
});

export const PATCH = managementRoute<{ id: string }>(PERMISSIONS.KEYS_MANAGE, async ({ req, params }) => {
  const body = await readBody(req, apiKeyUpdateSchema);
  const updated = await patchKey(params.id, {
    alias: body.alias,
    projectId: body.project_id,
    memberId: body.member_id,
    models: body.models,
    templateIds: body.template_ids,
    rpm: body.rpm_limit,
    tpm: body.tpm_limit,
    maxRequestCost: body.max_request_cost,
    allowedIps: body.allowed_ips,
    allowedEndpoints: body.allowed_endpoints,
    accessWindows: body.access_windows,
    accessTimeZone: body.access_time_zone,
    logContent: body.log_content,
    accountIds: body.account_ids,
    mcpServerIds: body.mcp_server_ids,
    blocked: body.blocked,
  }).catch((err: unknown) => {
    throw err instanceof Error && err.message === "NOT_FOUND" ? notFound("key") : err;
  });
  return respond(serializeApiKey(updated.key));
});

export const DELETE = managementRoute<{ id: string }>(PERMISSIONS.KEYS_MANAGE, async ({ params }) => {
  await requireApiKeyKind(params.id);
  const revoked = await revokeKey(params.id);
  return respond({ object: "api_key", id: revoked.id, deleted: true });
});
