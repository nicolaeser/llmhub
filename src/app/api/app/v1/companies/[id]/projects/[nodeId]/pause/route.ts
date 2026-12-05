import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { pauseCompanyNode } from "@/lib/tenancy/company-console";
import { nodeParamsSchema, pauseHoursSchema } from "@/schemas/app/companies";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  {
    permission: [PERMISSIONS.TENANCY_MANAGE, PERMISSIONS.TENANCY_READ],
    params: nodeParamsSchema,
    body: pauseHoursSchema,
  },
  ({ params, body }) => pauseCompanyNode({ kind: "project", id: params.nodeId, orgId: params.id, hours: body.hours }),
);
