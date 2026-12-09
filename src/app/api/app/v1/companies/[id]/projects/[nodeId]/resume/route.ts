import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { resumeCompanyNode } from "@/lib/tenancy/company-console";
import { emptyBodySchema } from "@/schemas/app/auth";
import { nodeParamsSchema } from "@/schemas/app/companies";

export const dynamic = "force-dynamic";

export const POST = appRoute(
  {
    permission: [PERMISSIONS.TENANCY_MANAGE, PERMISSIONS.TENANCY_READ],
    params: nodeParamsSchema,
    body: emptyBodySchema,
  },
  ({ params }) => resumeCompanyNode({ kind: "project", id: params.nodeId, orgId: params.id }),
);
