import { appRoute } from "@/lib/app-api/http";
import { signOutAppSession } from "@/lib/auth/app-sessions";
import { emptyBodySchema } from "@/schemas/app/auth";

export const POST = appRoute({ permission: null, body: emptyBodySchema, status: 204, allowRecheck: true, anyRole: true }, () =>
  signOutAppSession(),
);
