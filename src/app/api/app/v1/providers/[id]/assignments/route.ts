import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { saveAssignments } from "@/lib/providers/account-routing";
import { assignmentsSchema } from "@/schemas/app/providers";
import { idParamsSchema } from "@/schemas/app/strict";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  { permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true, params: idParamsSchema, body: assignmentsSchema },
  ({ params, body }) => saveAssignments({ ...body, providerId: params.id }),
);
