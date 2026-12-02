import "server-only";
import prisma from "@/lib/db/prisma";
import { keyKindOf } from "@/lib/keys/kind";
import { notFound } from "@/lib/management/http";

export async function requireApiKeyKind(id: string): Promise<void> {
  const row = await prisma.virtualKey.findUnique({ where: { id }, select: { kind: true } });
  if (row && keyKindOf(row.kind) !== "api") throw notFound("key");
}
