import { publicAppRoute } from "@/lib/app-api/http";
import { APP_AUTH_RATE } from "@/lib/app-api/sign-in";
import { requestPasswordReset } from "@/lib/auth/self-service-requests";
import { appForgotPasswordSchema } from "@/schemas/app/auth";

export const dynamic = "force-dynamic";

export const POST = publicAppRoute({ body: appForgotPasswordSchema, rate: APP_AUTH_RATE }, ({ req, body }) =>
  requestPasswordReset(body.email, req.headers),
);
