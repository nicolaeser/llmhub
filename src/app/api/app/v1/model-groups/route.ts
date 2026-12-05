import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createModelGroup, loadModels } from "@/lib/models/groups";
import { modelGroupCreateSchema } from "@/schemas/app/models";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.MODELS_READ, platformOnly: true }, () => loadModels());

export const POST = appRoute(
  { permission: PERMISSIONS.MODELS_MANAGE, platformOnly: true, body: modelGroupCreateSchema },
  ({ body }) => createModelGroup(body),
);
