import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { testFeatureModel } from "@/lib/models/feature-model-test";
import { featureModelTestBodySchema } from "@/schemas/app/guardrails";

export const dynamic = "force-dynamic";

export const maxDuration = 120;

export const POST = appRoute(
  { permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, body: featureModelTestBodySchema },
  ({ body }) => testFeatureModel(body),
);
