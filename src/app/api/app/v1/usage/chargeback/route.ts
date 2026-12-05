import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { chargebackDownload } from "@/lib/usage/usage-files";
import { usageQuerySchema } from "@/schemas/app/usage";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.SPEND_READ, query: usageQuerySchema }, ({ query }) =>
  chargebackDownload(query),
);
