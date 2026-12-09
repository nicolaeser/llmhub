import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadConnectGuide } from "@/lib/keys/connect-guide";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.KEYS_READ }, () => loadConnectGuide());
