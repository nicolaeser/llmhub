import { Activity, CircleDollarSign, Coins, KeyRound, Plug, type LucideIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import StatCard from "@/components/console/stat-card";
import type { NumberFormatName } from "@/i18n/formats";
import type { OverviewPage, Tone } from "@/types/console";

type Stat = {
  label: string;
  value: number;
  format?: NumberFormatName;
  hint: string;
  icon: LucideIcon;
  tone: Tone;
};

const GRIDS = ["", "grid-cols-1", "grid-cols-2", "grid-cols-2 sm:grid-cols-3 max-sm:[&>*:last-child]:col-span-2", "grid-cols-2 lg:grid-cols-4"];

export default function GatewayStats({ data }: { data: OverviewPage }) {
  const t = useTranslations("Overview.stats");
  const stats: Stat[] = [];
  if (data.today && data.week) {
    stats.push(
      {
        label: t("requestsToday"),
        value: data.today.requests,
        hint: t("weekRequests", { count: data.week.requests }),
        icon: Activity,
        tone: data.today.requests > 0 ? "accent" : "neutral",
      },
      {
        label: t("spendToday"),
        value: data.today.spend,
        format: "money",
        hint: t("weekSpend", { amount: data.week.spend }),
        icon: CircleDollarSign,
        tone: data.today.spend > 0 ? "accent" : "neutral",
      },
    );
    if (!data.providers || !data.keys) {
      stats.push({
        label: t("tokensToday"),
        value: data.today.tokens,
        format: "compact",
        hint: t("weekTokens", { count: data.week.tokens }),
        icon: Coins,
        tone: data.today.tokens > 0 ? "accent" : "neutral",
      });
    }
  }
  if (data.keys) {
    stats.push({
      label: t("activeKeys"),
      value: data.keys.active,
      hint: t("keysTotal", { count: data.keys.total }),
      icon: KeyRound,
      tone: data.keys.active > 0 ? "accent" : "neutral",
    });
  }
  if (data.providers) {
    stats.push({
      label: t("providersOnline"),
      value: data.providers.online,
      hint: t("providersTotal", { count: data.providers.total }),
      icon: Plug,
      tone: data.providers.total === 0 ? "neutral" : data.providers.online < data.providers.total ? "warning" : "success",
    });
  }

  if (!stats.length) return null;
  return (
    <div className={`grid gap-3 *:row-span-3 *:grid *:grid-rows-subgrid ${GRIDS[stats.length]}`}>
      {stats.map((stat) => (
        <StatCard key={stat.label} {...stat} />
      ))}
    </div>
  );
}
