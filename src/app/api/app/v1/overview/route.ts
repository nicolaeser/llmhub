import { appRoute } from "@/lib/app-api/http";
import { canOpenSection } from "@/lib/console/nav-access";
import { loadOverview } from "@/lib/console/overview";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: null }, () => loadOverview(canOpenSection));
