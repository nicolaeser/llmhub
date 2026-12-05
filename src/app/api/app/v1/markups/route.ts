import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadMarkups, saveMarkup } from "@/lib/pricing/markups";
import { appMarkupSchema } from "@/schemas/app/usage";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.PRICING_READ, platformOnly: true }, () => loadMarkups());

export const POST = appRoute(
  { permission: PERMISSIONS.PRICING_MANAGE, platformOnly: true, body: appMarkupSchema },
  ({ body }) => saveMarkup(body),
);
