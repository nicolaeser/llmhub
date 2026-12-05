import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { saveGuardrailPolicy } from "@/lib/settings/guardrail-policies";
import { guardrailPolicyBodySchema } from "@/schemas/app/guardrails";

export const dynamic = "force-dynamic";

export const PUT = appRoute(
  { permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, body: guardrailPolicyBodySchema },
  ({ body }) => saveGuardrailPolicy(body),
);
