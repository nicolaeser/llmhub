"use client";

import { useState, useTransition } from "react";
import { Button, Chip, Spinner, toast, useOverlayState } from "@heroui/react";
import {
  Cable,
  Gauge,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcwKey,
  Share2,
  ShieldCheck,
  ShieldOff,
  Trash2,
  Unplug,
  Wallet,
} from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import ConfirmDialog from "@/components/console/confirm-dialog";
import EmptyState from "@/components/console/empty-state";
import PageStatus, { LoadError } from "@/components/console/page-status";
import RowCard, { type RowDetail } from "@/components/console/row-cards";
import { PlanBadge } from "@/components/console/subscription-badge";
import { useErrorToast } from "@/components/console/use-error-toast";
import { kindIcon } from "@/components/providers/kind-icons";
import RowMenu, { type RowMenuItem } from "@/components/providers/row-menu";
import { StepUpDialog } from "@/components/security/step-up-dialog";
import { useActionData } from "@/lib/hooks/use-action-data";
import { useClock } from "@/lib/hooks/use-clock";
import { isActionFail } from "@/lib/http/action-result";
import type {
  ConnectAccountPool,
  ConnectAccountStatus,
  ConnectLinkView,
  ConnectPage,
  ConnectShareCreated,
  ConnectShareView,
  ConnectSyncOutcome,
  ConnectUsage,
} from "@/types/connect";
import {
  deleteConnectLinkAction,
  deleteConnectShareAction,
  loadConnectPageAction,
  renewConnectShareTokenAction,
  setConnectLinkLoggingAction,
  syncAllConnectLinksAction,
  syncConnectLinkAction,
  updateConnectShareAction,
  updateProviderAction,
} from "../_action";
import ConnectInviteDialog from "./connect-invite-dialog";
import ConnectJoinDialog from "./connect-join-dialog";
import ConnectLoggingChip, { ConnectPiiChip } from "./connect-logging-chip";
import ConnectShareDialog from "./connect-share-dialog";
import ConnectStatsSection from "./connect-stats";
import {
  ACCOUNT_POOLS,
  ACCOUNT_STATUS_COLOR,
  LINK_STATE_COLOR,
  linkState,
  reservePercent,
  reserves,
  SHARE_STATE_COLOR,
  shareState,
} from "./connect-view";
import ShareBudgetMeter from "./share-budget-meter";

type LinkAction = "sync" | "noLogging" | "allowLogging" | "noPii" | "allowPii" | "disconnect";
type ShareAction = "edit" | "pause" | "resume" | "invite" | "delete";

type AccountLine = {
  id: string;
  kind: string;
  pool: ConnectAccountPool;
  enabled?: boolean;
  account: string;
  plan: string;
  status: ConnectAccountStatus;
  usage: ConnectUsage;
};

const LINKS_TITLE = "connect-links";
const SHARES_TITLE = "connect-shares";

export default function ConnectTab({ onAccountsChanged }: { onAccountsChanged: () => void }) {
  const t = useTranslations("HubConnect");
  const tProviders = useTranslations("Providers");
  const tCommon = useTranslations("Common");
  const format = useFormatter();
  const now = useClock(60_000);
  const showError = useErrorToast();
  const page = useActionData<ConnectPage>(loadConnectPageAction);
  const { data, setData } = page;
  const [busy, setBusy] = useState<string | null>(null);
  const [, startAction] = useTransition();
  const [syncingAll, startSyncAll] = useTransition();
  const [editing, setEditing] = useState<ConnectShareView | null>(null);
  const [target, setTarget] = useState<ConnectShareView | null>(null);
  const [leaving, setLeaving] = useState<ConnectLinkView | null>(null);
  const [invite, setInvite] = useState<{ invite: string; label: string } | null>(null);
  const [dialogKey, setDialogKey] = useState(0);
  const shareDialog = useOverlayState();
  const joinState = useOverlayState();
  const inviteState = useOverlayState();
  const renewState = useOverlayState();
  const deleteState = useOverlayState();
  const leaveState = useOverlayState();

  if (!data) return <PageStatus state={page} layout="table" />;

  const { canManage } = data;

  function putShare(share: ConnectShareView) {
    setData((current) => ({
      ...current,
      shares: current.shares.some((row) => row.id === share.id)
        ? current.shares.map((row) => (row.id === share.id ? share : row))
        : [share, ...current.shares],
    }));
  }

  function putLink(link: ConnectLinkView) {
    setData((current) => ({
      ...current,
      links: current.links.some((row) => row.id === link.id)
        ? current.links.map((row) => (row.id === link.id ? link : row))
        : [link, ...current.links],
    }));
  }

  function reveal(result: ConnectShareCreated) {
    putShare(result.share);
    setInvite({ invite: result.invite, label: result.share.label });
    inviteState.open();
  }

  function joined(outcome: ConnectSyncOutcome) {
    putLink(outcome.link);
    onAccountsChanged();
  }

  function openShare(share: ConnectShareView | null) {
    setEditing(share);
    setDialogKey((key) => key + 1);
    shareDialog.open();
  }

  function run(id: string, work: () => Promise<void>) {
    setBusy(id);
    startAction(async () => {
      await work();
      setBusy(null);
    });
  }

  function sync(link: ConnectLinkView) {
    run(link.id, async () => {
      const result = await syncConnectLinkAction(link.id);
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      putLink(result.link);
      onAccountsChanged();
      if (result.result?.failure) showError(result.result.failure);
      else toast(t("links.synced", { label: result.link.label }), { variant: "success" });
    });
  }

  function syncAll() {
    startSyncAll(async () => {
      const result = await syncAllConnectLinksAction();
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      const { links, synced, total } = result;
      setData((current) => ({ ...current, links }));
      onAccountsChanged();
      if (synced === total) toast(t("links.syncedAll", { count: total }), { variant: "success" });
      else toast(t("links.syncedSome", { synced, total }), { variant: "warning" });
    });
  }

  function setLogging(link: ConnectLinkView, patch: { requireNoLogging?: boolean; requireNoPii?: boolean }) {
    run(link.id, async () => {
      const result = await setConnectLinkLoggingAction({ id: link.id, ...patch });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      putLink(result.link);
      onAccountsChanged();
      if (result.result?.failure) showError(result.result.failure);
      else if (patch.requireNoLogging !== undefined) {
        toast(t("links.loggingSaved", { only: String(patch.requireNoLogging), label: result.link.label }), { variant: "success" });
      } else if (patch.requireNoPii !== undefined) {
        toast(t("links.piiSaved", { only: String(patch.requireNoPii), label: result.link.label }), { variant: "success" });
      }
    });
  }

  function leave() {
    const link = leaving;
    if (!link) return;
    run(link.id, async () => {
      const result = await deleteConnectLinkAction(link.id);
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      setData((current) => ({ ...current, links: current.links.filter((row) => row.id !== result.id) }));
      onAccountsChanged();
      toast(t("links.disconnected", { label: link.label }), { variant: "success" });
    });
  }

  function setEnabled(share: ConnectShareView, enabled: boolean) {
    run(share.id, async () => {
      const result = await updateConnectShareAction({
        id: share.id,
        label: share.label,
        accountIds: share.accounts.map((account) => account.providerId),
        usageCeiling: share.usageCeiling,
        enabled,
      });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      putShare(result);
      toast(t("shares.toggled", { enabled: String(enabled), label: result.label }), { variant: "success" });
    });
  }

  function setMirrorEnabled(link: ConnectLinkView, line: AccountLine, enabled: boolean) {
    run(line.id, async () => {
      const result = await updateProviderAction({ id: line.id, name: "", baseUrl: "", apiKey: "", enabled });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      putLink({
        ...link,
        accounts: link.accounts.map((account) => (account.providerId === line.id ? { ...account, enabled: result.provider.enabled } : account)),
      });
      onAccountsChanged();
      toast(tProviders("toasts.enabled", { enabled: String(result.provider.enabled), name: result.provider.name }), {
        variant: "success",
      });
    });
  }

  function remove() {
    const share = target;
    if (!share) return;
    run(share.id, async () => {
      const result = await deleteConnectShareAction(share.id);
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      setData((current) => ({ ...current, shares: current.shares.filter((row) => row.id !== result.id) }));
      toast(t("shares.deleted", { label: share.label }), { variant: "success" });
    });
  }

  async function renewWithCode(code: string): Promise<string | null> {
    if (!target) return null;
    const result = await renewConnectShareTokenAction({ id: target.id, code });
    if (isActionFail(result)) return result.error;
    reveal(result);
    return null;
  }

  function onShareAction(share: ConnectShareView, action: ShareAction) {
    if (action === "edit") openShare(share);
    if (action === "pause") setEnabled(share, false);
    if (action === "resume") setEnabled(share, true);
    if (action === "invite") {
      setTarget(share);
      renewState.open();
    }
    if (action === "delete") {
      setTarget(share);
      deleteState.open();
    }
  }

  function onLinkAction(link: ConnectLinkView, action: LinkAction) {
    if (action === "sync") sync(link);
    if (action === "noLogging") setLogging(link, { requireNoLogging: true });
    if (action === "allowLogging") setLogging(link, { requireNoLogging: false });
    if (action === "noPii") setLogging(link, { requireNoPii: true });
    if (action === "allowPii") setLogging(link, { requireNoPii: false });
    if (action === "disconnect") {
      setLeaving(link);
      leaveState.open();
    }
  }

  const usageText = (usage: ConnectUsage) =>
    t("usage", {
      requests: usage.requests,
      tokens: format.number(usage.tokens, { notation: "compact", maximumFractionDigits: 1 }),
      cost: format.number(usage.cost, "money"),
    });

  const seen = (at: string | null) => (at ? format.relativeTime(new Date(at), Math.max(Number(now), Date.parse(at))) : t("never"));

  const accountList = (label: string, lines: AccountLine[], link?: ConnectLinkView) => (
    <ul aria-label={label} className="space-y-2">
      {lines.map((line) => {
        const Icon = kindIcon(line.kind);
        return (
          <li key={line.id} className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="flex min-w-0 flex-1 basis-56 items-center gap-2">
              <Icon size={14} aria-hidden className="shrink-0 text-muted" />
              <span className="min-w-0 break-words">
                {line.account || tProviders(line.pool === "api" ? "kindName" : "kindShort", { kind: line.kind })}
              </span>
              <PlanBadge plan={line.plan} />
              {line.status !== "active" ? (
                <Chip size="sm" variant="soft" color={ACCOUNT_STATUS_COLOR[line.status]} className="whitespace-nowrap">
                  {t("accountStatus", { status: line.status })}
                </Chip>
              ) : line.enabled === false ? (
                <Chip size="sm" variant="soft" color="warning" className="whitespace-nowrap">
                  {t("accountStatus", { status: "paused" })}
                </Chip>
              ) : null}
            </span>
            <span className="text-xs whitespace-nowrap text-muted tabular-nums">{usageText(line.usage)}</span>
            {link && canManage && line.pool === "api" ? (
              <Button
                size="sm"
                variant="ghost"
                isIconOnly
                isPending={busy === line.id}
                aria-label={t("links.mirrorToggle", {
                  enabled: String(line.enabled !== false),
                  name: line.account || tProviders("kindName", { kind: line.kind }),
                })}
                onPress={() => setMirrorEnabled(link, line, line.enabled === false)}
              >
                {line.enabled === false ? <Play size={14} aria-hidden /> : <Pause size={14} aria-hidden />}
              </Button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );

  const accountDetails = (
    lines: AccountLine[],
    listLabel: (pool: ConnectAccountPool) => string,
    empty: string,
    link?: ConnectLinkView,
  ): RowDetail[] => {
    if (lines.length === 0) {
      return [{ label: t("columns.accounts"), value: <span className="text-muted">{empty}</span>, wide: true }];
    }
    return ACCOUNT_POOLS.flatMap((pool) => {
      const pooled = lines.filter((line) => line.pool === pool);
      if (pooled.length === 0) return [];
      return [{ label: t("columns.pool", { pool }), value: accountList(listLabel(pool), pooled, link), wide: true }];
    });
  };

  const shareLimitChips = (share: ConnectShareView) =>
    share.settings.allowApi ? (
      <>
        <Chip size="sm" variant="soft" color="warning" className="whitespace-nowrap">
          {t("shares.apiShared")}
        </Chip>
        {share.budgetUsage ? null : (
          <Chip size="sm" variant="soft" className="whitespace-nowrap tabular-nums">
            <Wallet size={12} aria-hidden />
            {t("shares.budgetChip", {
              capped: String(share.settings.budget > 0),
              amount: format.number(share.settings.budget, "money"),
              period: share.settings.budgetPeriod,
            })}
          </Chip>
        )}
        {share.settings.rpm > 0 ? (
          <Chip size="sm" variant="soft" className="whitespace-nowrap tabular-nums">
            <Gauge size={12} aria-hidden />
            {t("shares.rpmChip", { rpm: share.settings.rpm })}
          </Chip>
        ) : null}
      </>
    ) : null;

  const linkItems = (link: ConnectLinkView): RowMenuItem<LinkAction>[] => [
    { id: "sync", label: t("links.sync"), icon: RefreshCw },
    link.requireNoLogging
      ? { id: "allowLogging", label: t("links.allowLogging"), icon: ShieldOff }
      : { id: "noLogging", label: t("links.requireNoLogging"), icon: ShieldCheck },
    link.requireNoPii
      ? { id: "allowPii", label: t("links.allowPii"), icon: ShieldOff }
      : { id: "noPii", label: t("links.requireNoPii"), icon: ShieldCheck },
    { id: "disconnect", label: t("links.disconnect"), icon: Unplug, danger: true },
  ];

  const shareItems = (share: ConnectShareView): RowMenuItem<ShareAction>[] => [
    { id: "edit", label: tCommon("edit"), icon: Pencil },
    share.enabled ? { id: "pause", label: t("shares.pause"), icon: Pause } : { id: "resume", label: t("shares.resume"), icon: Play },
    { id: "invite", label: t("shares.newInvite"), icon: RotateCcwKey },
    { id: "delete", label: t("shares.delete"), icon: Trash2, danger: true },
  ];

  return (
    <div className="space-y-8">
      <LoadError state={page} />
      <p className="max-w-3xl text-sm text-muted">{t("intro")}</p>

      <section aria-labelledby={LINKS_TITLE} className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 basis-72 space-y-1">
            <h2 id={LINKS_TITLE} className="text-base font-semibold text-foreground">
              {t("links.title")}
            </h2>
            <p className="text-sm text-muted">{t("links.description")}</p>
          </div>
          {canManage && data.links.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="tertiary" isPending={syncingAll} onPress={syncAll}>
                {({ isPending }) => (
                  <>
                    {isPending ? <Spinner color="current" size="sm" /> : <RefreshCw size={14} aria-hidden />}
                    {t("links.syncAll")}
                  </>
                )}
              </Button>
              <Button size="sm" variant="secondary" onPress={joinState.open}>
                <Cable size={14} aria-hidden />
                {t("links.join")}
              </Button>
            </div>
          ) : null}
        </div>
        {data.links.length === 0 ? (
          <EmptyState
            icon={Cable}
            title={t("links.empty")}
            description={t("links.emptyHint")}
            action={
              canManage ? (
                <Button variant="secondary" onPress={joinState.open}>
                  <Cable size={16} aria-hidden />
                  {t("links.join")}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <ul aria-label={t("links.title")} className="grid grid-cols-1 gap-3 xl:grid-cols-2">
            {data.links.map((link) => {
              const state = linkState(link);
              return (
                <RowCard
                  key={link.id}
                  title={link.label}
                  description={t("links.host", { host: link.host, versioned: String(Boolean(link.hostVersion)), version: link.hostVersion })}
                  aside={
                    <>
                      <Chip size="sm" variant="soft" color={LINK_STATE_COLOR[state]} className="whitespace-nowrap">
                        {state === "held" ? t("links.heldState", { reason: link.holdReason }) : t("links.state", { state })}
                      </Chip>
                      {canManage ? (
                        <RowMenu
                          label={t("actionsFor", { label: link.label })}
                          items={linkItems(link)}
                          pending={syncingAll || busy === link.id}
                          onAction={(action) => onLinkAction(link, action)}
                        />
                      ) : null}
                    </>
                  }
                  chips={
                    <>
                      <ConnectLoggingChip logging={link.logging} />
                      <ConnectPiiChip pii={link.pii} />
                      {link.requireNoLogging ? (
                        <Chip size="sm" variant="soft" className="whitespace-nowrap">
                          <ShieldCheck size={12} aria-hidden />
                          {t("links.noLoggingOnly")}
                        </Chip>
                      ) : null}
                      {link.requireNoPii ? (
                        <Chip size="sm" variant="soft" className="whitespace-nowrap">
                          <ShieldCheck size={12} aria-hidden />
                          {t("links.noPiiOnly")}
                        </Chip>
                      ) : null}
                      {reserves(link.usageCeiling) ? (
                        <Chip size="sm" variant="soft" className="whitespace-nowrap">
                          {t("links.reserve", { percent: format.number(link.usageCeiling / 100, "percent") })}
                        </Chip>
                      ) : null}
                    </>
                  }
                  details={[
                    ...(state === "active"
                      ? []
                      : [
                          {
                            label: tCommon("status"),
                            value: (
                              <span className="text-warning">
                                {state === "held"
                                  ? t("links.heldHint", { reason: link.holdReason, logging: link.logging, pii: link.pii })
                                  : t("links.stateHint", { state })}
                              </span>
                            ),
                            wide: true,
                          },
                        ]),
                    { label: t("columns.logging"), value: t("links.loggingHint", { logging: link.logging }), wide: true },
                    { label: t("columns.pii"), value: t("links.piiHint", { pii: link.pii }), wide: true },
                    ...accountDetails(
                      link.accounts.map((account) => ({ ...account, id: account.providerId })),
                      (pool) => t("links.accountsOf", { label: link.label, pool }),
                      t("links.noAccounts"),
                      link,
                    ),
                    { label: t("columns.usage", { days: data.usageDays }), value: usageText(link.usage) },
                    { label: t("columns.synced"), value: seen(link.syncedAt) },
                  ]}
                />
              );
            })}
          </ul>
        )}
      </section>

      <section aria-labelledby={SHARES_TITLE} className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 basis-72 space-y-1">
            <h2 id={SHARES_TITLE} className="text-base font-semibold text-foreground">
              {t("shares.title")}
            </h2>
            <p className="text-sm text-muted">{t("shares.description")}</p>
          </div>
          {canManage && data.shares.length > 0 ? (
            <Button size="sm" isDisabled={data.shareable.length === 0} onPress={() => openShare(null)}>
              <Plus size={14} aria-hidden />
              {t("shares.create")}
            </Button>
          ) : null}
        </div>
        {data.shares.length === 0 ? (
          <EmptyState
            icon={Share2}
            title={t("shares.empty")}
            description={t("shares.emptyHint", { accounts: data.shareable.length })}
            action={
              canManage && data.shareable.length > 0 ? (
                <Button onPress={() => openShare(null)}>
                  <Plus size={16} aria-hidden />
                  {t("shares.create")}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <ul aria-label={t("shares.title")} className="grid grid-cols-1 gap-3 xl:grid-cols-2">
            {data.shares.map((share) => {
              const state = shareState(share);
              return (
                <RowCard
                  key={share.id}
                  title={share.label}
                  description={t("shares.createdBy", {
                    named: String(Boolean(share.createdBy)),
                    name: share.createdBy,
                    date: format.dateTime(new Date(share.createdAt), { dateStyle: "medium" }),
                  })}
                  aside={
                    <>
                      <Chip size="sm" variant="soft" color={SHARE_STATE_COLOR[state]} className="whitespace-nowrap">
                        {t("shares.state", { state })}
                      </Chip>
                      {canManage ? (
                        <RowMenu
                          label={t("actionsFor", { label: share.label })}
                          items={shareItems(share)}
                          pending={busy === share.id}
                          onAction={(action) => onShareAction(share, action)}
                        />
                      ) : null}
                    </>
                  }
                  chips={
                    <>
                      <ConnectLoggingChip logging={share.logsContent ? "on" : "off"} />
                      <ConnectPiiChip pii={share.inspectsPii ? "on" : "off"} />
                      {share.peerNoLogging ? (
                        <Chip size="sm" variant="soft" className="whitespace-nowrap">
                          <ShieldCheck size={12} aria-hidden />
                          {t("shares.peerNoLogging")}
                        </Chip>
                      ) : null}
                      {share.peerNoPii ? (
                        <Chip size="sm" variant="soft" className="whitespace-nowrap">
                          <ShieldCheck size={12} aria-hidden />
                          {t("shares.peerNoPii")}
                        </Chip>
                      ) : null}
                      {reserves(share.usageCeiling) ? (
                        <Chip size="sm" variant="soft" className="whitespace-nowrap">
                          {t("shares.reserve", { percent: format.number(reservePercent(share.usageCeiling) / 100, "percent") })}
                        </Chip>
                      ) : null}
                      {shareLimitChips(share)}
                    </>
                  }
                  details={[
                    ...(share.refusedAt
                      ? [
                          {
                            label: t("shares.refusedLabel"),
                            value: (
                              <span className="text-warning">
                                {t("shares.refused", {
                                  named: String(Boolean(share.refusedPeer)),
                                  name: share.refusedPeer,
                                  date: format.dateTime(new Date(share.refusedAt), { dateStyle: "medium", timeStyle: "short" }),
                                })}
                              </span>
                            ),
                            wide: true,
                          },
                        ]
                      : []),
                    ...(share.settings.allowApi && share.budgetUsage
                      ? [
                          {
                            label: t("columns.budget"),
                            value: <ShareBudgetMeter usage={share.budgetUsage} period={share.settings.budgetPeriod} label={share.label} />,
                            wide: true,
                          },
                        ]
                      : []),
                    {
                      label: t("columns.logging"),
                      value: (
                        <span className={share.logsContent && share.peerNoLogging ? "text-warning" : undefined}>
                          {t("shares.loggingHint", {
                            logged: String(share.logsContent),
                            peer: String(share.peerNoLogging),
                          })}
                        </span>
                      ),
                      wide: true,
                    },
                    {
                      label: t("columns.pii"),
                      value: (
                        <span className={share.inspectsPii && share.peerNoPii ? "text-warning" : undefined}>
                          {t("shares.piiHint", {
                            inspected: String(share.inspectsPii),
                            peer: String(share.peerNoPii),
                          })}
                        </span>
                      ),
                      wide: true,
                    },
                    ...accountDetails(
                      share.accounts.map((account) => ({ ...account, id: account.providerId })),
                      (pool) => t("shares.accountsOf", { label: share.label, pool }),
                      t("shares.noAccounts"),
                    ),
                    { label: t("columns.usage", { days: data.usageDays }), value: usageText(share.usage) },
                    {
                      label: t("columns.peer"),
                      value: share.lastSeenAt
                        ? t("shares.peer", {
                            named: String(Boolean(share.peerName)),
                            name: share.peerName,
                            seen: seen(share.lastSeenAt),
                          })
                        : t("shares.peerWaiting"),
                    },
                  ]}
                />
              );
            })}
          </ul>
        )}
      </section>

      <ConnectStatsSection shares={data.shares} links={data.links} />

      {canManage ? (
        <>
          <ConnectShareDialog
            key={`share-${dialogKey}`}
            state={shareDialog}
            editing={editing}
            accounts={data.shareable}
            gatewayLogs={data.gatewayLogs}
            platformPii={data.platformPii}
            onCreated={reveal}
            onSaved={putShare}
          />
          <ConnectJoinDialog key={`join-${data.links.length}`} state={joinState} onJoined={joined} />
          <ConnectInviteDialog state={inviteState} invite={invite?.invite ?? null} label={invite?.label ?? ""} />
          <StepUpDialog
            state={renewState}
            title={t("shares.renewTitle")}
            description={t("shares.renewDescription", { label: target?.label ?? "" })}
            confirmLabel={t("shares.newInvite")}
            onConfirm={renewWithCode}
          />
          <ConfirmDialog
            state={deleteState}
            title={t("shares.deleteTitle", { label: target?.label ?? "" })}
            description={t("shares.deleteDescription")}
            confirmLabel={t("shares.delete")}
            cancelLabel={tCommon("cancel")}
            pending={busy !== null && busy === target?.id}
            onConfirm={remove}
          />
          <ConfirmDialog
            state={leaveState}
            title={t("links.disconnectTitle", { label: leaving?.label ?? "" })}
            description={t("links.disconnectDescription", { count: leaving?.accounts.length ?? 0 })}
            confirmLabel={t("links.disconnect")}
            cancelLabel={tCommon("cancel")}
            pending={busy !== null && busy === leaving?.id}
            onConfirm={leave}
          />
        </>
      ) : null}
    </div>
  );
}
