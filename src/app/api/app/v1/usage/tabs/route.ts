import { appRoute } from "@/lib/app-api/http";
import { loadUsageTabs } from "@/lib/usage/dashboard";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: null }, () => loadUsageTabs());
