import { publicAppRoute } from "@/lib/app-api/http";
import { APP_AUTH_RATE, appSecondFactor } from "@/lib/app-api/sign-in";
import { appSecondFactorSchema } from "@/schemas/app/auth";

export const POST = publicAppRoute({ body: appSecondFactorSchema, rate: APP_AUTH_RATE }, ({ body }) =>
  appSecondFactor(body),
);
