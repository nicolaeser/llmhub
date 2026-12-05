import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { deleteCompany, editCompany } from "@/lib/tenancy/company-console";
import { loadCompany } from "@/lib/tenancy/structure";
import { companyParamsSchema, companyWriteSchema } from "@/schemas/app/companies";

export const dynamic = "force-dynamic";

const MANAGE = [PERMISSIONS.TENANCY_MANAGE, PERMISSIONS.TENANCY_READ];

export const GET = appRoute({ permission: PERMISSIONS.TENANCY_READ, params: companyParamsSchema }, ({ params }) =>
  loadCompany(params.id),
);

export const PATCH = appRoute(
  { permission: MANAGE, platformOnly: true, params: companyParamsSchema, body: companyWriteSchema },
  ({ params, body }) => editCompany({ id: params.id, alias: body.alias }),
);

export const DELETE = appRoute({ permission: MANAGE, platformOnly: true, params: companyParamsSchema }, ({ params }) =>
  deleteCompany(params.id),
);
