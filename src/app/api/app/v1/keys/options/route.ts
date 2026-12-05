import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadKeyOptions } from "@/lib/keys/manage";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.KEYS_MANAGE }, () => loadKeyOptions());
