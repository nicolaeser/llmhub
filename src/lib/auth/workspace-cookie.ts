import "server-only";
import { cookies } from "next/headers";
import db from "@/lib/db/prisma";

const isProduction = process.env.NODE_ENV === "production";
export const WORKSPACE_COOKIE = isProduction ? "__Host-llmhub-workspace" : "llmhub_workspace";

const cookieBase = {
  path: "/",
  httpOnly: true,
  secure: isProduction,
  sameSite: "lax" as const,
};

export async function validWorkspaceOrgId(switches: boolean, value: string | null | undefined): Promise<string | null> {
  if (!switches || !value || !/^[a-z0-9]{8,64}$/i.test(value)) return null;
  const org = await db.orm.public.Organization.where({ id: value }).select("id").first();
  return org?.id ?? null;
}

export async function readWorkspaceOrgId(switches: boolean): Promise<string | null> {
  if (!switches) return null;
  return validWorkspaceOrgId(switches, (await cookies()).get(WORKSPACE_COOKIE)?.value ?? "");
}

export async function writeWorkspaceCookie(orgId: string | null): Promise<void> {
  const store = await cookies();
  if (!orgId) {
    store.set(WORKSPACE_COOKIE, "", { ...cookieBase, maxAge: 0 });
    return;
  }
  store.set(WORKSPACE_COOKIE, orgId, { ...cookieBase, maxAge: 60 * 60 * 24 * 365 });
}
