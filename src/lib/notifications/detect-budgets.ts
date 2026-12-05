import "server-only";
import db from "@/lib/db/prisma";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { money } from "@/lib/utils/money";
import { budgetSeverity } from "@/lib/notifications/catalog";
import { activeReaders, recipientsAmong } from "@/lib/notifications/audience";
import { highestCrossed, userThresholds } from "@/lib/notifications/detection";
import { writeNotifications, type NotificationEntry } from "@/lib/notifications/publish";
import type { NotificationAudience, NotificationTarget } from "@/types/notifications";

export type BudgetHolder = {
  kind: "key" | "user" | "member" | "team" | "org" | "project";
  id: string;
  alias: string;
  spend: number;
  cap: number;
  period: string;
  target: NotificationTarget;
  audience: NotificationAudience;
};

const tenancy = (orgId: string | null): NotificationAudience => ({
  kind: "permission",
  permission: PERMISSIONS.TENANCY_READ,
  orgId,
});

const period = (resetAt: Date | null) => resetAt?.toISOString() ?? "open";

export async function loadBudgetHolders(): Promise<BudgetHolder[]> {
  const [keys, users, members, teams, orgs, projects] = await Promise.all([
    db.orm.public.VirtualKey.where((row) => row.maxBudget.gt("0"))
      .select("id", "spend", "maxBudget", "spendResetAt", "keyAlias", "prefix", "userId", "orgId")
      .all(),
    db.orm.public.User.where((row) => row.maxBudget.gt("0"))
      .select("id", "spend", "maxBudget", "spendResetAt", "username")
      .all(),
    db.orm.public.Member.where((row) => row.maxBudget.gt("0"))
      .select("id", "spend", "maxBudget", "spendResetAt", "name", "orgId")
      .all(),
    db.orm.public.Team.where((row) => row.maxBudget.gt("0"))
      .select("id", "spend", "maxBudget", "spendResetAt", "alias", "orgId")
      .all(),
    db.orm.public.Organization.where((row) => row.maxBudget.gt("0"))
      .select("id", "spend", "maxBudget", "spendResetAt", "alias")
      .all(),
    db.orm.public.Project.where((row) => row.maxBudget.gt("0"))
      .select("id", "spend", "maxBudget", "spendResetAt", "alias", "orgId")
      .all(),
  ]);
  const numbers = (row: { spend: string; maxBudget: string; spendResetAt: Date | null }) => ({
    spend: money(row.spend),
    cap: money(row.maxBudget),
    period: period(row.spendResetAt),
  });
  return [
    ...keys.map((row) => ({
      kind: "key" as const,
      id: row.id,
      alias: row.keyAlias || row.prefix,
      ...numbers(row),
      target: { kind: "key" as const, id: row.id },
      audience: {
        kind: "permission" as const,
        permission: PERMISSIONS.KEYS_READ_ALL,
        orgId: row.orgId,
        owners: row.userId ? [row.userId] : [],
      },
    })),
    ...users.map((row) => ({
      kind: "user" as const,
      id: row.id,
      alias: row.username,
      ...numbers(row),
      target: { kind: "console-user" as const, id: row.id },
      audience: {
        kind: "permission" as const,
        permission: PERMISSIONS.USERS_READ,
        orgId: null,
        platformOnly: true,
        owners: [row.id],
      },
    })),
    ...members.map((row) => ({
      kind: "member" as const,
      id: row.id,
      alias: row.name,
      ...numbers(row),
      target: { kind: "person" as const, id: row.id, params: { companyId: row.orgId } },
      audience: tenancy(row.orgId),
    })),
    ...teams.map((row) => ({
      kind: "team" as const,
      id: row.id,
      alias: row.alias,
      ...numbers(row),
      target: { kind: "department" as const, id: row.id },
      audience: tenancy(row.orgId),
    })),
    ...orgs.map((row) => ({
      kind: "org" as const,
      id: row.id,
      alias: row.alias,
      ...numbers(row),
      target: { kind: "company" as const, id: row.id },
      audience: tenancy(row.id),
    })),
    ...projects.map((row) => ({
      kind: "project" as const,
      id: row.id,
      alias: row.alias,
      ...numbers(row),
      target: { kind: "project" as const, id: row.id },
      audience: tenancy(row.orgId),
    })),
  ];
}

export async function notifyBudgetThresholds(all: readonly BudgetHolder[], instance: readonly number[]): Promise<number> {
  const holders = all.filter((holder) => holder.cap > 0 && holder.spend > 0);
  if (!holders.length) return 0;
  const readers = await activeReaders();
  const settings = await userThresholds(readers.map((reader) => reader.id));
  const entries: NotificationEntry[] = [];
  for (const holder of holders) {
    const pct = (holder.spend / holder.cap) * 100;
    for (const recipient of recipientsAmong(readers, holder.audience)) {
      const threshold = highestCrossed(pct, settings.get(recipient.userId)?.budget ?? instance);
      if (threshold === null) continue;
      entries.push({
        draft: {
          type: "budget_threshold",
          severity: budgetSeverity(threshold),
          params: { entityKind: holder.kind, alias: holder.alias, threshold, spend: holder.spend, cap: holder.cap },
          target: holder.target,
          audience: holder.audience,
          dedupeKey: `budget:${holder.kind}:${holder.id}:${holder.cap}:${threshold}:${holder.period}`,
        },
        recipients: [recipient],
      });
    }
  }
  return (await writeNotifications(entries)).length;
}
