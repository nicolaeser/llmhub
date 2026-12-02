import type { Condition } from "@prisma/orm-postgres/orm-client";
import { GateError } from "@/lib/gateway/errors";
import type { Principal } from "@/types/gateway";
import type { VectorScope, VectorStoreOwner } from "@/types/rag";

export function storeOwner(principal: Principal): VectorStoreOwner {
  const orgId = principal.orgId || null;
  const projectId = principal.key?.project_id || "";
  if (projectId) return { orgId, projectId, memberId: null, userId: null };
  const memberId = principal.key?.member_id || principal.memberId || "";
  if (memberId) return { orgId, projectId: null, memberId, userId: null };
  if (principal.userId) return { orgId, projectId: null, memberId: null, userId: principal.userId };
  throw new GateError(403, "permission_denied", "this key has no project, person, or owner that can hold vector stores");
}

export type StoreMatch = Partial<VectorStoreOwner>;

type OwnerField = { eq(value: string): Condition; isNull(): Condition };
type Logic = { and(...conditions: Condition[]): Condition; or(...conditions: Condition[]): Condition };

export function storeIn(fns: Logic, store: Record<keyof VectorStoreOwner, OwnerField>, matches: readonly StoreMatch[]): Condition {
  return fns.or(
    ...matches.map((match) =>
      fns.and(
        ...(Object.entries(match) as [keyof VectorStoreOwner, string | null | undefined][]).flatMap(([field, value]) =>
          value === undefined ? [] : [value === null ? store[field].isNull() : store[field].eq(value)],
        ),
      ),
    ),
  );
}

function ownerStores(owner: VectorStoreOwner): StoreMatch {
  if (owner.projectId) return { orgId: owner.orgId, projectId: owner.projectId };
  if (owner.memberId) return { orgId: owner.orgId, memberId: owner.memberId };
  return { orgId: owner.orgId, userId: owner.userId, projectId: null, memberId: null };
}

export function ownedStores(principal: Principal): StoreMatch {
  return ownerStores(storeOwner(principal));
}

export function companyStores(orgId: string): StoreMatch {
  return { orgId, projectId: null, memberId: null, userId: null };
}

export function ownerReadableStores(owner: VectorStoreOwner): StoreMatch[] {
  const own = ownerStores(owner);
  return owner.orgId ? [own, companyStores(owner.orgId)] : [own];
}

export function readableStores(principal: Principal): StoreMatch[] {
  return ownerReadableStores(storeOwner(principal));
}

export function scopeOf(row: VectorStoreOwner): VectorScope {
  if (row.projectId) return "project";
  if (row.memberId) return "member";
  if (row.userId) return "user";
  return "organization";
}

export function ownsStore(principal: Principal, row: VectorStoreOwner): boolean {
  const owner = storeOwner(principal);
  if ((row.orgId ?? null) !== owner.orgId) return false;
  if (owner.projectId) return row.projectId === owner.projectId;
  if (owner.memberId) return row.memberId === owner.memberId;
  return row.userId === owner.userId && !row.projectId && !row.memberId;
}

export function readsStore(principal: Principal, row: VectorStoreOwner): boolean {
  if (ownsStore(principal, row)) return true;
  return Boolean(principal.orgId) && row.orgId === principal.orgId && scopeOf(row) === "organization";
}
