import "server-only";
import db from "@/lib/db/prisma";
import { keyKindOf } from "@/lib/keys/kind";
import { notFound } from "@/lib/management/http";

export async function requireApiKeyKind(id: string): Promise<void> {
  const row = await db.orm.public.VirtualKey.select("kind").where({ id }).first();
  if (row && keyKindOf(row.kind) !== "api") throw notFound("key");
}
