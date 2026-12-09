import { appRoute } from "@/lib/app-api/http";
import { confirmAccountTotpReplacement } from "@/lib/auth/account-console";
import { totpConfirmSchema } from "@/schemas/app/account";

export const dynamic = "force-dynamic";

export const POST = appRoute({ permission: null, body: totpConfirmSchema }, ({ body }) =>
  confirmAccountTotpReplacement(body),
);
