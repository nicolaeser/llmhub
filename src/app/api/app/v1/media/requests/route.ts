import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { mediaRequestPage } from "@/lib/gateway/media/media-usage-report";
import { mediaRequestsQuerySchema } from "@/schemas/app/media";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.SPEND_READ, query: mediaRequestsQuerySchema }, ({ query }) =>
  mediaRequestPage(query),
);
