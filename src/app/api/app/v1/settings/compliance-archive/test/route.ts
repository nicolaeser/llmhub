import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { testComplianceArchive } from "@/lib/settings/compliance-archive";
import { complianceArchiveBodySchema } from "@/schemas/app/settings";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  { permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, body: complianceArchiveBodySchema },
  ({ body }) => testComplianceArchive(body),
);
