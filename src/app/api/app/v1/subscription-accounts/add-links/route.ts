import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createSubAddLink, loadSubAddLinks } from "@/lib/providers/sub-add-links";
import { subAddLinkBodySchema } from "@/schemas/app/providers";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.PROVIDERS_READ, platformOnly: true }, () => loadSubAddLinks());

export const POST = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, body: subAddLinkBodySchema, stepUp: true },
  ({ body }) => createSubAddLink(body),
);
