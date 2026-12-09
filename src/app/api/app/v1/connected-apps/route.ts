import { appRoute } from "@/lib/app-api/http";
import { loadConnectedApps } from "@/lib/oauth/grants";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: null }, () => loadConnectedApps());
