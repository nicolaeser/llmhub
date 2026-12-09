import { publicAppRoute } from "@/lib/app-api/http";
import { APP_AUTH_RATE, appStartEnrollment } from "@/lib/app-api/sign-in";
import { appChallengeSchema } from "@/schemas/app/auth";

export const POST = publicAppRoute({ body: appChallengeSchema, rate: APP_AUTH_RATE }, ({ body }) =>
  appStartEnrollment(body),
);
