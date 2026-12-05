import "server-only";
import db from "@/lib/db/prisma";

export type CompanyChildKind = "team" | "project" | "member" | "report";

async function ownerOrg(kind: CompanyChildKind, id: string): Promise<string | null> {
  if (kind === "team") return (await db.orm.public.Team.where({ id }).select("orgId").first())?.orgId ?? null;
  if (kind === "project") return (await db.orm.public.Project.where({ id }).select("orgId").first())?.orgId ?? null;
  if (kind === "member") return (await db.orm.public.Member.where({ id }).select("orgId").first())?.orgId ?? null;
  return (await db.orm.public.UsageReport.where({ id }).select("orgId").first())?.orgId ?? null;
}

export async function assertCompanyChild(kind: CompanyChildKind, id: string, orgId: string): Promise<void> {
  if ((await ownerOrg(kind, id)) !== orgId) throw new Error("NOT_FOUND");
}
