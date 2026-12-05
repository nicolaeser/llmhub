import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadKeyDetailPage, patchKey, revokeKey } from "@/lib/keys/manage";
import { appKeyPatchSchema, keyParamsSchema } from "@/schemas/app/keys";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.KEYS_READ, params: keyParamsSchema }, ({ params }) =>
  loadKeyDetailPage(params.id),
);

export const PATCH = appRoute(
  { permission: PERMISSIONS.KEYS_MANAGE, params: keyParamsSchema, body: appKeyPatchSchema },
  ({ params, body }) => patchKey(params.id, body),
);

export const DELETE = appRoute({ permission: PERMISSIONS.KEYS_MANAGE, params: keyParamsSchema }, ({ params }) =>
  revokeKey(params.id),
);
