import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadComplianceArchive, saveComplianceArchive } from "@/lib/settings/compliance-archive";
import { complianceArchiveBodySchema } from "@/schemas/app/settings";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.SETTINGS_READ, platformOnly: true }, () =>
  loadComplianceArchive(),
);

export const PUT = appRoute(
  { permission: PERMISSIONS.SETTINGS_MANAGE, platformOnly: true, body: complianceArchiveBodySchema },
  ({ body }) => saveComplianceArchive(body),
);
