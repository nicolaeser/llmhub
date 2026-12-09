import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadApiRef } from "@/lib/keys/api-reference";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.KEYS_READ }, () => loadApiRef());
