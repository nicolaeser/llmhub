import { limitGroups, summaryGroups } from "@/lib/gateway/upstreams/limit-groups";
import type {
  AccountState,
  LimitGroup,
  LimitSnapshot,
  LimitSummary,
  PartialLimits,
  ProviderConnectView,
  ProviderView,
  SubscriptionLimits,
} from "@/types/providers";
import { accountState, partialLimits, recoveryAt } from "./account-status";

export const ACCOUNT_SUMMARY_SIZE = 3;

export type AccountMenuAction =
  | "details"
  | "refresh"
  | "signIn"
  | "edit"
  | "relink"
  | "access"
  | "pause"
  | "resume"
  | "import"
  | "disconnect";

export type AccountRow = {
  state: AccountState;
  title: string;
  subtitle: string | null;
  plan: string;
  sharedVia: string | null;
  connect: ProviderConnectView | null;
  manageOff: boolean;
  partial: PartialLimits | null;
  limits: SubscriptionLimits | null;
  groups: LimitGroup[];
  summary: LimitSummary;
  detailed: boolean;
  recovery: number | null;
  needsSignIn: boolean;
  refreshable: boolean;
  held: boolean;
  failure: string;
  nextCheck: number | null;
  restricted: boolean;
  assignments: number;
  lastUsed: number | null;
  ceiling: number;
};

export function accountRow(
  row: ProviderView,
  entry: LimitSnapshot | undefined,
  reports: boolean,
  now: number,
): AccountRow {
  const state = accountState(row, entry, reports, now);
  const limits = entry?.limits ?? null;
  const groups = limitGroups(row.kind, limits, now);
  const summary = summaryGroups(groups, ACCOUNT_SUMMARY_SIZE);
  const account = row.signIn?.account ?? "";
  const needsSignIn = !row.connect && (row.signIn?.status !== "active" || entry?.error === "SIGN_IN_EXPIRED");
  const failure = entry?.error && entry.error !== "SIGN_IN_EXPIRED" ? entry.error : "";
  return {
    state,
    title: account || row.name,
    subtitle: account ? row.name : null,
    plan: limits?.plan || row.signIn?.plan || "",
    sharedVia: row.sharedVia,
    connect: row.connect,
    manageOff: row.sharedVia !== null && !row.manageActive,
    partial: state === "available" ? partialLimits(row, entry, now) : null,
    limits,
    groups,
    summary,
    detailed: summary.more > 0 || groups.some((group) => group.members.length > 1),
    recovery: state === "limited" ? recoveryAt(row, entry, now) : null,
    needsSignIn,
    refreshable: reports && !needsSignIn && state !== "withheld",
    held: entry?.retryAt ? Date.parse(entry.retryAt) > now : false,
    failure,
    nextCheck: failure && entry?.nextAt ? Math.max(Date.parse(entry.nextAt), now) : null,
    restricted: row.restricted,
    assignments: row.assignments.length,
    lastUsed: row.lastUsedAt ? Date.parse(row.lastUsedAt) : null,
    ceiling: row.usageCeiling,
  };
}

export function accountMenuActions(
  canManage: boolean,
  row: Pick<ProviderView, "enabled"> & { connect?: ProviderConnectView | null },
  account: Pick<AccountRow, "needsSignIn" | "refreshable">,
): AccountMenuAction[] {
  const readable: AccountMenuAction[] = account.refreshable ? ["details", "refresh"] : ["details"];
  if (!canManage) return readable;
  if (row.connect) return [...readable, "edit", "access", row.enabled ? "pause" : "resume", "import"];
  return [
    ...readable,
    ...(account.needsSignIn ? (["signIn", "edit"] as const) : (["edit", "relink"] as const)),
    "access",
    row.enabled ? "pause" : "resume",
    "import",
    "disconnect",
  ];
}

export function accountMatches(row: ProviderView, query: string, labels: string[] = []): boolean {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return true;
  const shown = [row.signIn?.account ?? "", row.name, row.signIn?.plan ?? "", row.sharedVia ?? "", row.connect?.label ?? ""];
  return [...shown, ...labels].some((value) =>
    value.toLocaleLowerCase().includes(needle),
  );
}
