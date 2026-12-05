import { appRoute } from "@/lib/app-api/http";
import { revokeAccountSession } from "@/lib/auth/account-console";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const DELETE = appRoute({ permission: null, params: idParamsSchema }, ({ params }) =>
  revokeAccountSession({ id: params.id }),
);
