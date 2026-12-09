import "server-only";
import db, { type Queryable } from "@/lib/db/prisma";
import { isUniqueViolation } from "@/lib/db/errors";
import { instanceSlugFrom, uniqueInstanceSlug } from "@/lib/mcp/instance-slug";

export const MCP_INSTANCE_SLUG_CONSTRAINT = "McpInstallation_serverId_slug_key";

const SLUG_ATTEMPTS = 5;

export type InstanceInsert = {
  serverId: string;
  orgId: string | null;
  name: string;
  description: string;
  enabled: boolean;
  baseUrl: string;
  authType: string;
  authHeader: string;
  authSecret: string;
};

export async function takenSlugs(serverId: string, q: Queryable = db): Promise<string[]> {
  const rows = await q.orm.public.McpInstallation.where({ serverId }).select("id", "slug").all();
  return rows.flatMap((row) => (row.slug ? [row.slug] : []));
}

export async function insertInstance(
  data: InstanceInsert,
  requestedSlug?: string,
  q: Queryable = db,
  attempts = SLUG_ATTEMPTS,
): Promise<{ id: string; slug: string }> {
  for (let attempt = 1; ; attempt += 1) {
    const slug = requestedSlug ?? uniqueInstanceSlug(instanceSlugFrom(data.name), await takenSlugs(data.serverId, q));
    try {
      const created = await q.orm.public.McpInstallation.select("id").create({ ...data, slug });
      return { id: created.id, slug };
    } catch (err) {
      if (!isUniqueViolation(err, MCP_INSTANCE_SLUG_CONSTRAINT)) throw err;
      if (requestedSlug || attempt >= attempts) throw new Error("MCP_INSTANCE_SLUG_TAKEN", { cause: err });
    }
  }
}

export function primaryCompanyInstance(serverId: string, orgId: string, q: Queryable = db) {
  return q.orm.public.McpInstallation.where({ serverId, orgId })
    .select("id", "authType", "authSecret")
    .orderBy([(row) => row.createdAt.asc(), (row) => row.id.asc()])
    .first();
}
