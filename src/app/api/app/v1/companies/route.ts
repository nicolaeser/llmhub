import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { createCompany, loadCompanyDirectory } from "@/lib/tenancy/structure";
import { companyWriteSchema } from "@/schemas/app/companies";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.TENANCY_READ }, () => loadCompanyDirectory());

export const POST = appRoute(
  { permission: PERMISSIONS.TENANCY_MANAGE, platformOnly: true, body: companyWriteSchema },
  ({ body }) => createCompany(body),
);
