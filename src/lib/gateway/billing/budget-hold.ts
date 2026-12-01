import "server-only";
import { randomUUID } from "node:crypto";
import db, { type Queryable, type Tx } from "@/lib/db/prisma";
import { money } from "@/lib/utils/money";
import type { BudgetCeiling, HoldOutcome } from "@/types/billing";
import type { BudgetKind } from "@/types/structure";

export const HOLD_TTL_MS = 15 * 60_000;
const HOLD_TRANSACTION = { timeout: 10_000 } as const;
const LOCK_ORDER: readonly BudgetKind[] = ["key", "user", "member", "team", "org", "project"];

function holderKey(kind: string, id: string): string {
  return `${kind}:${id}`;
}

function lockOrder(ceiling: BudgetCeiling): number {
  return LOCK_ORDER.indexOf(ceiling.kind);
}

function lockedHolder(tx: Tx, kind: BudgetKind, id: string): Promise<{ spend: string } | null> {
  switch (kind) {
    case "key":
      return tx.orm.public.VirtualKey.select("spend").where({ id }).forNoKeyUpdate().first();
    case "user":
      return tx.orm.public.User.select("spend").where({ id }).forNoKeyUpdate().first();
    case "member":
      return tx.orm.public.Member.select("spend").where({ id }).forNoKeyUpdate().first();
    case "team":
      return tx.orm.public.Team.select("spend").where({ id }).forNoKeyUpdate().first();
    case "org":
      return tx.orm.public.Organization.select("spend").where({ id }).forNoKeyUpdate().first();
    case "project":
      return tx.orm.public.Project.select("spend").where({ id }).forNoKeyUpdate().first();
  }
}

async function lockedSpend(tx: Tx, kind: BudgetKind, id: string): Promise<number | null> {
  const row = await lockedHolder(tx, kind, id);
  return row ? money(row.spend) : null;
}

export async function reserveBudget(
  input: { ceilings: BudgetCeiling[]; wanted: number; minimum: number; release: string[] },
  now = new Date(),
): Promise<HoldOutcome> {
  const ordered = [...input.ceilings].sort((a, b) => lockOrder(a) - lockOrder(b));
  return db.transaction(async (tx): Promise<HoldOutcome> => {
    if (input.release.length) await settleHolds(tx, input.release);
    const spends = new Map<string, number>();
    for (const ceiling of ordered) {
      const spend = await lockedSpend(tx, ceiling.kind, ceiling.id);
      if (spend !== null) spends.set(holderKey(ceiling.kind, ceiling.id), spend);
    }
    const live = ordered.filter((ceiling) => spends.has(holderKey(ceiling.kind, ceiling.id)));
    if (!live.length) return { granted: true, holdId: "", amount: input.wanted };
    const held = await tx.orm.public.BudgetHold.where((hold, { fns }) =>
      fns.and(
        hold.expiresAt.gt(now),
        fns.or(...live.map((ceiling) => fns.and(hold.entityType.eq(ceiling.kind), hold.entityId.eq(ceiling.id)))),
      ),
    )
      .groupBy("entityType", "entityId")
      .aggregate((aggregate) => ({ amount: aggregate.sum("amount") }));
    const heldBy = new Map(held.map((row) => [holderKey(row.entityType, row.entityId), money(row.amount)]));
    let available = Number.POSITIVE_INFINITY;
    let binding: BudgetKind | null = null;
    for (const ceiling of live) {
      const key = holderKey(ceiling.kind, ceiling.id);
      const left = ceiling.limit - spends.get(key)! - (heldBy.get(key) ?? 0);
      if (left < available) {
        available = left;
        binding = ceiling.kind;
      }
    }
    const amount = Math.min(input.wanted, available);
    if (!(available > 0) || amount < input.minimum) {
      return { granted: false, available: Math.max(0, available), binding };
    }
    const holdId = randomUUID();
    const expiresAt = new Date(now.getTime() + HOLD_TTL_MS);
    await tx.orm.public.BudgetHold.createAndCount(
      live.map((ceiling) => ({ holdId, entityType: ceiling.kind, entityId: ceiling.id, amount: String(amount), expiresAt })),
    );
    return { granted: true, holdId, amount };
  }, HOLD_TRANSACTION);
}

export async function settleHolds(q: Queryable, holdIds: string[]): Promise<number> {
  return q.orm.public.BudgetHold.where((hold) => hold.holdId.in(holdIds)).deleteAndCount();
}

export async function releaseHolds(holdIds: string[]): Promise<void> {
  if (holdIds.length) await settleHolds(db, holdIds);
}

export async function sweepExpiredHolds(now: Date): Promise<number> {
  return db.orm.public.BudgetHold.where((hold) => hold.expiresAt.lt(now)).deleteAndCount();
}
