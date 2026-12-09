import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { testPolicies } from "@/lib/settings/guardrail-policies";
import { policyTestBodySchema } from "@/schemas/app/guardrails";

export const dynamic = "force-dynamic";

export const POST = appRoute({ permission: PERMISSIONS.SETTINGS_READ, body: policyTestBodySchema }, ({ body }) =>
  testPolicies(body),
);
