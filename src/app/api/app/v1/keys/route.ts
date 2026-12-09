import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createKey, loadKeysPage } from "@/lib/keys/manage";
import { appKeyCreateSchema } from "@/schemas/app/keys";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.KEYS_READ }, () => loadKeysPage());

export const POST = appRoute({ permission: PERMISSIONS.KEYS_MANAGE, body: appKeyCreateSchema }, ({ body }) =>
  createKey(body),
);
