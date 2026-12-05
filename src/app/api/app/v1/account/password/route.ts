import { appRoute } from "@/lib/app-api/http";
import { changeAccountPassword } from "@/lib/auth/account-console";
import { accountPasswordSchema } from "@/schemas/app/account";

export const dynamic = "force-dynamic";

export const PUT = appRoute({ permission: null, body: accountPasswordSchema }, ({ body }) =>
  changeAccountPassword(body),
);
