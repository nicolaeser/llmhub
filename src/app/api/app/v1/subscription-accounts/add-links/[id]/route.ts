import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { deleteSubAddLink } from "@/lib/providers/sub-add-links";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const DELETE = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, params: idParamsSchema },
  ({ params }) => deleteSubAddLink(params.id),
);
