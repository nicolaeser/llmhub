import { appRoute } from "@/lib/app-api/http";
import { loadAppSession } from "@/lib/auth/app-sessions";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: null }, () => loadAppSession());
