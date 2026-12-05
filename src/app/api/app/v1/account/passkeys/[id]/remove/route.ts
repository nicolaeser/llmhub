import { appRoute } from "@/lib/app-api/http";
import { removeAccountPasskey } from "@/lib/auth/account-console";
import { passkeyRemoveBodySchema } from "@/schemas/app/account";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: null, params: idParamsSchema, body: passkeyRemoveBodySchema, stepUp: true },
  ({ params, body }) => removeAccountPasskey({ ...body, id: params.id }),
);
