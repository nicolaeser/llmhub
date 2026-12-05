import { exchangeAppCode } from "@/lib/app-api/authorization";
import { publicAppRoute } from "@/lib/app-api/http";
import { APP_TOKEN_RATE } from "@/lib/app-api/sign-in";
import { appTokenSchema } from "@/schemas/app/authorize";

export const dynamic = "force-dynamic";

export const POST = publicAppRoute({ body: appTokenSchema, rate: APP_TOKEN_RATE }, ({ body }) =>
  exchangeAppCode({ code: body.code, codeVerifier: body.codeVerifier }),
);
