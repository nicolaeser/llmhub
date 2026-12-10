"use client";

import type { ReactNode } from "react";
import { Card, Pressable } from "@heroui/react";
import {
  Blocks,
  Code2,
  FileText,
  ImagePlus,
  Library,
  Lightbulb,
  ListChecks,
  PenLine,
  type LucideIcon,
} from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import IconTile from "@/components/console/icon-tile";
import { useClock } from "@/lib/hooks/use-clock";
import ChatAurora from "./chat-aurora";
import ChatIllustration from "./chat-illustration";
import { dayPart, firstName, hourOf, pickSuggestions, type SuggestionFeatures, type SuggestionId } from "./thread-view";

const GREETING_TICK_MS = 60_000;

const SUGGESTION_ICONS: Record<SuggestionId, LucideIcon> = {
  tools: Blocks,
  knowledge: Library,
  image: ImagePlus,
  document: FileText,
  write: PenLine,
  explain: Lightbulb,
  code: Code2,
  plan: ListChecks,
};

export default function ChatEmpty({
  name,
  features,
  onPick,
  children,
}: {
  name: string;
  features: SuggestionFeatures;
  onPick: (prompt: string) => void;
  children: ReactNode;
}) {
  const t = useTranslations("ChatThread.empty");
  const format = useFormatter();
  const now = useClock(GREETING_TICK_MS);
  const part = dayPart(hourOf(format.dateTime(now, { hour: "numeric", hourCycle: "h23" })));
  const shownName = firstName(name);
  const suggestions = pickSuggestions(features);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-y-auto">
      <ChatAurora variant="hero" className="absolute inset-x-0 top-0 h-96 w-full sm:h-[30rem]" />
      <div className="relative mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center gap-6 px-4 py-8 sm:gap-8 sm:px-6 sm:py-12">
        <div className="flex flex-col items-center gap-3 text-center sm:gap-4">
          <ChatIllustration className="max-w-52 sm:max-w-72" />
          <div className="space-y-1">
            <h2 className="text-xl font-semibold tracking-tight text-balance text-foreground sm:text-2xl">
              {t("greeting", { part, hasName: String(Boolean(shownName)), name: shownName })}
            </h2>
            <p className="text-sm text-muted sm:text-base">{t("lead")}</p>
          </div>
        </div>
        <div className="w-full">{children}</div>
        <section aria-label={t("suggestions")} className="grid gap-3 sm:grid-cols-2">
          {suggestions.map((id, index) => (
            <Pressable key={id} onPress={() => onPick(t(`suggestion.${id}.prompt`))}>
              <Card
                role="button"
                tabIndex={0}
                className={`cursor-pointer flex-row items-center gap-3 px-3 py-3 outline-none hover:bg-surface-secondary focus-visible:status-focused motion-safe:transition-colors ${index > 1 ? "max-sm:hidden" : ""}`}
              >
                <IconTile icon={SUGGESTION_ICONS[id]} size="md" />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-foreground">{t(`suggestion.${id}.title`)}</span>
                  <span className="block text-xs text-muted">{t(`suggestion.${id}.hint`)}</span>
                </span>
              </Card>
            </Pressable>
          ))}
        </section>
      </div>
    </div>
  );
}
