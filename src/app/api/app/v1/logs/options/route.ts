import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadLogOptions } from "@/lib/gateway/request-logs/explorer";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.SPEND_READ }, () => loadLogOptions());
