import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { locateNode } from "@/lib/tenancy/structure";
import { locateQuerySchema } from "@/schemas/app/companies";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.TENANCY_READ, query: locateQuerySchema }, ({ query }) =>
  locateNode(query),
);
