import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { explicitDisplay } from "@/lib/export/display";
import { usagePdfDownload } from "@/lib/usage/usage-files";
import { usageExportQuerySchema } from "@/schemas/app/usage";

export const dynamic = "force-dynamic";

export const GET = appRoute(
  { permission: PERMISSIONS.SPEND_READ, query: usageExportQuerySchema },
  async ({ query: { locale, timeZone, ...query } }) => usagePdfDownload(query, await explicitDisplay(locale, timeZone)),
);
