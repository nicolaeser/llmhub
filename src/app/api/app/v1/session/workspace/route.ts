import { appRoute } from "@/lib/app-api/http";
import { changeAppWorkspace } from "@/lib/auth/app-sessions";
import { appWorkspaceSchema } from "@/schemas/app/auth";

export const PUT = appRoute({ permission: null, body: appWorkspaceSchema }, ({ body }) =>
  changeAppWorkspace(body.orgId),
);
