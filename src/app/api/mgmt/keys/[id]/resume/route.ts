import { PERMISSIONS } from "@/lib/auth/permissions";
import { resumeKey } from "@/lib/keys/manage";
import { managementRoute, respond } from "@/lib/management/http";
import { requireApiKeyKind } from "@/lib/management/keys";
import { serializeApiKey } from "@/lib/management/serialize";

export const POST = managementRoute<{ id: string }>(PERMISSIONS.KEYS_MANAGE, async ({ params }) => {
  await requireApiKeyKind(params.id);
  const resumed = await resumeKey(params.id);
  return respond(serializeApiKey(resumed.key));
});
