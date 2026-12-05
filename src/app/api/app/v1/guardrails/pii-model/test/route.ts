import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { testPiiModel } from "@/lib/models/feature-model-test";
import { piiModelTestBodySchema } from "@/schemas/app/guardrails";

export const dynamic = "force-dynamic";

export const maxDuration = 120;

export const POST = appRoute(
  { permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, body: piiModelTestBodySchema },
  ({ body }) => testPiiModel(body),
);
