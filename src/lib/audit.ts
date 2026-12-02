import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import prisma from "@/lib/db/prisma";
import type { AuditSource } from "@/types/audit";

const auditSource = new AsyncLocalStorage<AuditSource>();

export function runWithAuditSource<T>(source: AuditSource, fn: () => Promise<T>): Promise<T> {
  return auditSource.run(source, fn);
}

export function withAuditSource(after: unknown, source: AuditSource | undefined): unknown {
  if (!source) return after;
  if (after === undefined) return { via: source };
  if (after && typeof after === "object" && !Array.isArray(after)) return { ...after, via: source };
  return { value: after, via: source };
}

export async function writeAudit(input: {
  actor: string;
  action: string;
  objectType: string;
  objectId: string;
  before?: unknown;
  after?: unknown;
}): Promise<void> {
  const after = withAuditSource(input.after, auditSource.getStore());
  await prisma.gatewayAuditLog.create({
    data: {
      actor: input.actor,
      action: input.action,
      objectType: input.objectType,
      objectId: input.objectId,
      beforeJson:
        input.before === undefined ? "" : JSON.stringify(input.before),
      afterJson: after === undefined ? "" : JSON.stringify(after),
    },
  });
}
