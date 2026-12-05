import { publicAppRoute } from "@/lib/app-api/http";
import { APP_AUTH_RATE, appConfirmEnrollment } from "@/lib/app-api/sign-in";
import { appEnrollmentConfirmSchema } from "@/schemas/app/auth";

export const POST = publicAppRoute({ body: appEnrollmentConfirmSchema, rate: APP_AUTH_RATE }, ({ body }) =>
  appConfirmEnrollment(body),
);
