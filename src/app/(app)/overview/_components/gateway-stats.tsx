import { Activity, CircleDollarSign, Coins, KeyRound, Plug, type LucideIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import StatCard from "@/components/console/stat-card";
import type { NumberFormatName } from "@/i18n/formats";
import type { OverviewPage, Tone } from "@/types/console";

type Stat = {
  label: string;
  value: number | null;
  format?: NumberFormatName;
  hint: string | null;
  icon: LucideIcon;
  tone: Tone;
};

type StatVisibility = { usage: boolean; keys: boolean; providers: boolean };
type GatewayStatsProps = { data: OverviewPage; loading?: never } | { data?: never; loading: StatVisibility };

const GRIDS = ["", "grid-cols-1", "grid-cols-2", "grid-cols-2 sm:grid-cols-3 max-sm:[&>*:last-child]:col-span-2", "grid-cols-2 lg:grid-cols-4"];

export default function GatewayStats({ data, loading }: GatewayStatsProps) {
  const t = useTranslations("Overview");
  const { today, week, keys, providers } = data ?? {};
  const show = loading ?? { usage: Boolean(today && week), keys: Boolean(keys), providers: Boolean(providers) };
  const stats: Stat[] = [];
  if (show.usage) {
    stats.push(
      {
        label: t("stats.requestsToday"),
        value: today?.requests ?? null,
        hint: week ? t("stats.weekRequests", { count: week.requests }) : null,
        icon: Activity,
        tone: today && today.requests > 0 ? "accent" : "neutral",
      },
      {
        label: t("stats.spendToday"),
        value: today?.spend ?? null,
        format: "money",
        hint: week ? t("stats.weekSpend", { amount: week.spend }) : null,
        icon: CircleDollarSign,
        tone: today && today.spend > 0 ? "accent" : "neutral",
      },
    );
    if (!show.providers || !show.keys) {
      stats.push({
        label: t("stats.tokensToday"),
        value: today?.tokens ?? null,
        format: "compact",
        hint: week ? t("stats.weekTokens", { count: week.tokens }) : null,
        icon: Coins,
        tone: today && today.tokens > 0 ? "accent" : "neutral",
      });
    }
  }
  if (show.keys) {
    stats.push({
      label: t("stats.activeKeys"),
      value: keys?.active ?? null,
      hint: keys ? t("stats.keysTotal", { count: keys.total }) : null,
      icon: KeyRound,
      tone: keys && keys.active > 0 ? "accent" : "neutral",
    });
  }
  if (show.providers) {
    stats.push({
      label: t("stats.providersOnline"),
      value: providers?.online ?? null,
      hint: providers ? t("stats.providersTotal", { count: providers.total }) : null,
      icon: Plug,
      tone: !providers?.total ? "neutral" : providers.online < providers.total ? "warning" : "success",
    });
  }

  if (!stats.length) return null;
  return (
    <div className={`grid gap-3 *:row-span-3 *:grid *:grid-rows-subgrid ${GRIDS[stats.length]}`}>
      {stats.map((stat) => (
        <StatCard key={stat.label} {...stat} animateOnMount={false} />
      ))}
    </div>
  );
}
