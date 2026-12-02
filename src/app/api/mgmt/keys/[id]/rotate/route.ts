import { PERMISSIONS } from "@/lib/auth/permissions";
import { rotateKey } from "@/lib/keys/manage";
import { managementRoute, respond } from "@/lib/management/http";
import { requireApiKeyKind } from "@/lib/management/keys";
import { serializeApiKey } from "@/lib/management/serialize";

export const POST = managementRoute<{ id: string }>(PERMISSIONS.KEYS_MANAGE, async ({ params }) => {
  await requireApiKeyKind(params.id);
  const rotated = await rotateKey(params.id);
  return respond(serializeApiKey(rotated.key));
});
