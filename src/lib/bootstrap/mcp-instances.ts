import "server-only";
import db, { type Queryable } from "@/lib/db/prisma";
import { isUniqueViolation } from "@/lib/db/errors";
import { instanceSlugFrom, uniqueInstanceSlug } from "@/lib/mcp/instance-slug";
import { MCP_INSTANCE_SLUG_CONSTRAINT, takenSlugs } from "@/lib/mcp/instance-store";

export const MCP_INSTANCES_ADOPTED = "mcp_instances_adopted";

const SLUG_ATTEMPTS = 5;

type PendingInstance = { id: string; serverId: string; name: string; org: { alias: string } | null };

async function adoptInstance(q: Queryable, row: PendingInstance, taken: Set<string>): Promise<boolean> {
  const name = row.name || row.org?.alias || "";
  const base = instanceSlugFrom(name || row.id);
  for (let attempt = 1; attempt <= SLUG_ATTEMPTS; attempt += 1) {
    const slug = uniqueInstanceSlug(base, taken);
    taken.add(slug);
    try {
      return (
        (await q.orm.public.McpInstallation.where({ id: row.id })
          .where((installation) => installation.slug.isNull())
          .updateAndCount({ slug, name: name || slug })) > 0
      );
    } catch (err) {
      if (!isUniqueViolation(err, MCP_INSTANCE_SLUG_CONSTRAINT)) throw err;
      for (const current of await takenSlugs(row.serverId, q)) taken.add(current);
    }
  }
  return false;
}

export async function adoptMcpInstances(q: Queryable = db): Promise<{ instances: number }> {
  if (await q.orm.public.Setting.where({ key: MCP_INSTANCES_ADOPTED }).first()) return { instances: 0 };
  const pending = await q.orm.public.McpInstallation.where((installation) => installation.slug.isNull())
    .select("id", "serverId", "name")
    .include("org", (org) => org.select("alias"))
    .orderBy([
      (installation) => installation.serverId.asc(),
      (installation) => installation.createdAt.asc(),
      (installation) => installation.id.asc(),
    ])
    .all();
  const takenByServer = new Map<string, Set<string>>();
  let instances = 0;
  for (const row of pending) {
    let taken = takenByServer.get(row.serverId);
    if (!taken) {
      taken = new Set(await takenSlugs(row.serverId, q));
      takenByServer.set(row.serverId, taken);
    }
    if (await adoptInstance(q, row, taken)) instances += 1;
  }
  const left = await q.orm.public.McpInstallation.where((installation) => installation.slug.isNull())
    .select("id")
    .first();
  if (!left) await q.orm.public.Setting.createAndCount([{ key: MCP_INSTANCES_ADOPTED, value: "1" }], { onConflict: "skip" });
  return { instances };
}
