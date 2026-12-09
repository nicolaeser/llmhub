import { startSsoRecheck } from "@/lib/app-api/authorization";
import { appRoute } from "@/lib/app-api/http";
import { appRecheckSchema } from "@/schemas/app/authorize";

export const dynamic = "force-dynamic";

export const POST = appRoute({ permission: null, body: appRecheckSchema, allowRecheck: true }, ({ body }) =>
  startSsoRecheck(body),
);
