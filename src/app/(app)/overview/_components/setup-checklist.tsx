"use client";

import { buttonVariants, Card, Chip, Disclosure, ProgressBar, Separator } from "@heroui/react";
import { ArrowRight, Circle, CircleCheck, CircleDot } from "lucide-react";
import { useTranslations } from "next-intl";
import { Link } from "@/i18n/routing";
import { nextStep } from "@/lib/console/overview-view";
import type { OverviewStep } from "@/types/console";

function stepValues(step: OverviewStep) {
  return { logs: String(step.href === "/logs") };
}

export default function SetupChecklist({ steps }: { steps: readonly OverviewStep[] }) {
  const t = useTranslations("Overview.setup");
  const done = steps.filter((step) => step.done).length;
  const current = nextStep(steps);
  const progress = t("progress", { done, total: steps.length });

  return (
    <Card render={(props) => <section {...props} />} aria-label={t("title")}>
      <Disclosure>
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:gap-6">
          <div className={current ? "min-w-0 lg:w-56 lg:shrink-0" : "w-full"}>
            <Disclosure.Heading level={2}>
              <Disclosure.Trigger className="flex w-full items-center gap-2 text-left text-sm font-medium">
                {!current ? <CircleCheck size={16} aria-hidden className="shrink-0 text-success" /> : null}
                <span>{t("summary", { complete: String(!current) })}</span>
                <Chip variant="soft" size="sm">
                  {progress}
                </Chip>
                <Disclosure.Indicator />
              </Disclosure.Trigger>
            </Disclosure.Heading>
            {current ? (
              <ProgressBar size="sm" value={done} maxValue={steps.length} aria-label={t("title")} aria-valuetext={progress}>
                <ProgressBar.Track>
                  <ProgressBar.Fill />
                </ProgressBar.Track>
              </ProgressBar>
            ) : null}
          </div>
          {current ? (
            <Card.Header className="min-w-0 flex-1">
              <Card.Title>{t(`steps.${current.id}.title`)}</Card.Title>
              <Card.Description>{t(`steps.${current.id}.hint`, stepValues(current))}</Card.Description>
            </Card.Header>
          ) : null}
          {current?.href ? (
            <Link href={current.href} className={buttonVariants()}>
              {t(`steps.${current.id}.action`, stepValues(current))}
              <ArrowRight size={16} aria-hidden />
            </Link>
          ) : null}
        </div>
        <Disclosure.Content>
          <Disclosure.Body>
            <ol aria-label={t("title")}>
              {steps.map((step) => {
                const isCurrent = current?.id === step.id;
                const Mark = step.done ? CircleCheck : isCurrent ? CircleDot : Circle;
                const tone = step.done ? "text-success" : isCurrent ? "text-accent" : "text-muted";
                const title = t(`steps.${step.id}.title`);
                return (
                  <li key={step.id} aria-current={isCurrent ? "step" : undefined}>
                    <Separator isDecorative elementType="hr" />
                    <div className="flex items-center gap-3 py-2">
                      <Mark aria-hidden size={16} className={`shrink-0 ${tone}`} />
                      <div className="min-w-0 flex-1 break-words">
                        <p className="text-sm font-medium">
                          {title}
                          <span className="sr-only"> {t("status", { done: String(step.done) })}</span>
                        </p>
                        {!step.done && !isCurrent ? <p className="text-sm text-muted">{t(`steps.${step.id}.hint`, stepValues(step))}</p> : null}
                      </div>
                      {isCurrent ? (
                        <Chip size="sm" variant="soft" color="accent">
                          {t("next")}
                        </Chip>
                      ) : step.href ? (
                        <Link
                          href={step.href}
                          aria-label={t("openNamed", { name: title })}
                          className={buttonVariants({ size: "sm", variant: "ghost" })}
                        >
                          {t("open")}
                          <ArrowRight size={14} aria-hidden />
                        </Link>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ol>
          </Disclosure.Body>
        </Disclosure.Content>
      </Disclosure>
    </Card>
  );
}
