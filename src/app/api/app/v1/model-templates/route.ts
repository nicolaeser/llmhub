import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createTemplate, loadTemplates } from "@/lib/models/templates";
import { templateCreateBodySchema } from "@/schemas/app/models";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.MODELS_READ, platformOnly: true }, () => loadTemplates());

export const POST = appRoute(
  { permission: PERMISSIONS.MODELS_MANAGE, platformOnly: true, body: templateCreateBodySchema },
  ({ body }) => createTemplate(body),
);
