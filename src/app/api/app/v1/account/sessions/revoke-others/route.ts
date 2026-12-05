import { appRoute } from "@/lib/app-api/http";
import { revokeOtherAccountSessions } from "@/lib/auth/account-console";
import { emptyBodySchema } from "@/schemas/app/auth";

export const dynamic = "force-dynamic";

export const POST = appRoute({ permission: null, body: emptyBodySchema }, () => revokeOtherAccountSessions());
