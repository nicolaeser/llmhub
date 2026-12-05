import { appRoute } from "@/lib/app-api/http";
import { loadUpdateOverview } from "@/lib/updates/update-overview";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: null }, () => loadUpdateOverview());
