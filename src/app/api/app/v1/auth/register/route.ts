import { appRegister } from "@/lib/app-api/sign-in";
import { publicAppRoute } from "@/lib/app-api/http";
import { APP_AUTH_RATE } from "@/lib/app-api/sign-in";
import { appRegisterSchema } from "@/schemas/app/auth";

export const dynamic = "force-dynamic";

export const POST = publicAppRoute({ body: appRegisterSchema, rate: APP_AUTH_RATE }, ({ req, body }) =>
  appRegister(body, req.headers),
);
