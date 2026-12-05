import { publicAppRoute } from "@/lib/app-api/http";
import { APP_AUTH_RATE, appPasswordSignIn } from "@/lib/app-api/sign-in";
import { appPasswordSignInSchema } from "@/schemas/app/auth";

export const POST = publicAppRoute({ body: appPasswordSignInSchema, rate: APP_AUTH_RATE }, ({ body }) =>
  appPasswordSignIn(body),
);
