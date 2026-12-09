import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { deleteCompanyNode, saveCompanyMember } from "@/lib/tenancy/company-console";
import { nodeParamsSchema, personUpdateSchema } from "@/schemas/app/companies";

export const dynamic = "force-dynamic";

const MANAGE = [PERMISSIONS.TENANCY_MANAGE, PERMISSIONS.TENANCY_READ];

export const PATCH = appRoute(
  { permission: MANAGE, params: nodeParamsSchema, body: personUpdateSchema },
  ({ params, body }) => saveCompanyMember({ ...body, id: params.nodeId, orgId: params.id }),
);

export const DELETE = appRoute({ permission: MANAGE, params: nodeParamsSchema }, ({ params }) =>
  deleteCompanyNode({ kind: "member", id: params.nodeId, orgId: params.id }),
);
