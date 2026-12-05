import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { removePolicyOverride, savePolicyOverride } from "@/lib/settings/guardrail-policies";
import { overrideBodySchema, overrideParamsSchema } from "@/schemas/app/guardrails";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  { permission: PERMISSIONS.SETTINGS_MANAGE, params: overrideParamsSchema, body: overrideBodySchema },
  ({ params, body }) => savePolicyOverride({ ...body, ...params }),
);

export const DELETE = appRoute(
  { permission: PERMISSIONS.SETTINGS_MANAGE, params: overrideParamsSchema },
  ({ params }) => removePolicyOverride(params),
);
