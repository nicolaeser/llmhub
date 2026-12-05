import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { deleteCompanyNode, saveCompanyProject } from "@/lib/tenancy/company-console";
import { nodeParamsSchema, projectUpdateSchema } from "@/schemas/app/companies";

export const dynamic = "force-dynamic";

const MANAGE = [PERMISSIONS.TENANCY_MANAGE, PERMISSIONS.TENANCY_READ];

export const PATCH = appRoute(
  { permission: MANAGE, params: nodeParamsSchema, body: projectUpdateSchema },
  ({ params, body }) => saveCompanyProject({ ...body, id: params.nodeId, orgId: params.id }),
);

export const DELETE = appRoute({ permission: MANAGE, params: nodeParamsSchema }, ({ params }) =>
  deleteCompanyNode({ kind: "project", id: params.nodeId, orgId: params.id }),
);
