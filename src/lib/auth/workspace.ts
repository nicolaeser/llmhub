import "server-only";
import db from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { AuthError } from "@/lib/auth/errors";
import { requireAppSession, requireSession } from "@/lib/auth/guards";
import { choosesWorkspace } from "@/lib/auth/scope";
import { writeWorkspaceCookie } from "@/lib/auth/workspace-cookie";
import type { AuthenticatedSession } from "@/types/auth";
import type { WorkspaceChange } from "@/types/console";

async function chooseWorkspace(
  session: AuthenticatedSession,
  raw: unknown,
  store: (orgId: string | null) => Promise<void>,
): Promise<WorkspaceChange> {
  if (!choosesWorkspace(session)) throw new AuthError("FORBIDDEN");
  const orgId = typeof raw === "string" ? raw.trim() : "";
  if (!orgId) {
    await store(null);
    await writeAudit({
      actor: session.user.id,
      action: "workspace.clear",
      objectType: "organization",
      objectId: session.workspaceOrgId || "",
    });
    return { orgId: null, alias: "" };
  }
  const org = await db.orm.public.Organization.where({ id: orgId }).select("id", "alias").first();
  if (!org) throw new Error("NOT_FOUND");
  await store(org.id);
  await writeAudit({
    actor: session.user.id,
    action: "workspace.select",
    objectType: "organization",
    objectId: org.id,
    after: { alias: org.alias },
  });
  return { orgId: org.id, alias: org.alias };
}

export async function setWorkspace(raw: unknown) {
  return chooseWorkspace(await requireSession(), raw, writeWorkspaceCookie);
}

export async function setAppWorkspace(raw: unknown): Promise<WorkspaceChange> {
  const session = await requireAppSession();
  return chooseWorkspace(session, raw, async (orgId) => {
    await db.orm.public.Session.where({ id: session.sessionId }).updateAndCount({ workspaceOrgId: orgId });
  });
}
