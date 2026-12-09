import { appRoute } from "@/lib/app-api/http";
import { renameAccountPasskey } from "@/lib/auth/account-console";
import { passkeyRenameBodySchema } from "@/schemas/app/account";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const PATCH = appRoute(
  { permission: null, params: idParamsSchema, body: passkeyRenameBodySchema },
  ({ params, body }) => renameAccountPasskey({ ...body, id: params.id }),
);
