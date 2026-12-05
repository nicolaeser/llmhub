import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { loadAssignmentOptions } from "@/lib/providers/account-routing";

export const dynamic = "force-dynamic";

export const GET = appRoute({ permission: PERMISSIONS.PROVIDERS_MANAGE, platformOnly: true }, () =>
  loadAssignmentOptions(),
);
