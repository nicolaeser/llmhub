import { publicAppRoute } from "@/lib/app-api/http";
import { APP_AUTH_RATE, appCompletePasswordChange } from "@/lib/app-api/sign-in";
import { appPasswordChangeSchema } from "@/schemas/app/auth";

export const POST = publicAppRoute({ body: appPasswordChangeSchema, rate: APP_AUTH_RATE }, ({ body }) =>
  appCompletePasswordChange(body),
);
