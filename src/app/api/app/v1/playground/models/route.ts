import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadAliases } from "@/lib/models/aliases";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.PLAYGROUND_USE }, () => loadAliases());
