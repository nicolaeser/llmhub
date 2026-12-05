import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadUsage } from "@/lib/usage/dashboard";
import { usageQuerySchema } from "@/schemas/app/usage";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.SPEND_READ, query: usageQuerySchema }, ({ query }) =>
  loadUsage(query),
);
