import { publicAppRoute } from "@/lib/app-api/http";
import { APP_AUTH_RATE, appDiscoverSso } from "@/lib/app-api/sign-in";
import { appSsoDiscoverySchema } from "@/schemas/app/auth";

export const dynamic = "force-dynamic";

export const POST = publicAppRoute({ body: appSsoDiscoverySchema, rate: APP_AUTH_RATE }, ({ body }) => appDiscoverSso(body));
