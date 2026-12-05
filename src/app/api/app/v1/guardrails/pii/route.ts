import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { savePii } from "@/lib/settings/guardrail-policies";
import { piiBodySchema } from "@/schemas/app/guardrails";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  { permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, body: piiBodySchema },
  ({ body }) => savePii(body.policy, body.detector),
);
