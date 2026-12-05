import { appRoute } from "@/lib/app-api/http";
import { rotateAccountRecoveryCodes } from "@/lib/auth/account-console";
import { stepUpBodySchema } from "@/schemas/app/account";

export const dynamic = "force-dynamic";

export const POST = appRoute({ permission: null, body: stepUpBodySchema, stepUp: true }, ({ body }) =>
  rotateAccountRecoveryCodes(body),
);
