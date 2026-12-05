import { appRoute } from "@/lib/app-api/http";
import { loadSecurityOverview } from "@/lib/auth/account-console";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: null }, () => loadSecurityOverview());
