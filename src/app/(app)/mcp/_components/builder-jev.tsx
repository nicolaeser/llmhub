"use client";

import { Description, Label, ListBox, NumberField, Select, Switch } from "@heroui/react";
import { useTranslations } from "next-intl";
import ModelTestButton from "@/components/console/model-test";
import { InternalBadge } from "@/components/console/subscription-badge";
import { formats } from "@/i18n/formats";
import { DEFAULT_REVIEW_ROUNDS, MAX_REVIEW_ROUNDS, MIN_REVIEW_ROUNDS } from "@/schemas/mcp-build";
import type { McpBuilderModel } from "@/types/mcp";
import type { McpBuildReviewInput } from "@/types/mcp-build";
import { testFeatureModelAction } from "../_action";

const SAME_AS_BUILDER = "builder";

export const DEFAULT_REVIEW: McpBuildReviewInput = { enabled: true, rounds: DEFAULT_REVIEW_ROUNDS };

export default function BuilderJev({
  jevModel,
  builderModel,
  models,
  canTestModels,
  review,
  pending,
  onJevModel,
  onReview,
}: {
  jevModel: string;
  builderModel: string;
  models: McpBuilderModel[];
  canTestModels: boolean;
  review: McpBuildReviewInput;
  pending: boolean;
  onJevModel: (model: string) => void;
  onReview: (review: McpBuildReviewInput) => void;
}) {
  const t = useTranslations("Mcp");
  const current = models.find((item) => item.alias === jevModel) ?? null;
  const fallback = models.find((item) => item.alias === builderModel) ?? null;
  const selected = current?.alias ?? SAME_AS_BUILDER;
  const tested = current?.alias ?? fallback?.alias ?? "";

  return (
    <div className="flex flex-col gap-4">
      <Switch isSelected={review.enabled} onChange={(enabled) => onReview({ ...review, enabled })} isDisabled={pending}>
        <Switch.Content>
          <Switch.Control>
            <Switch.Thumb />
          </Switch.Control>
          <Label>{t("jev.enabled")}</Label>
        </Switch.Content>
        <Description>{t("jev.enabledHint")}</Description>
      </Switch>
      {review.enabled ? (
        <div className="grid gap-4 sm:grid-cols-2">
          {models.length ? (
            <Select
              fullWidth
              selectedKey={selected}
              onSelectionChange={(key) => {
                const next = String(key);
                if (next === SAME_AS_BUILDER) onJevModel("");
                else if (models.some((item) => item.alias === next)) onJevModel(next);
              }}
              isDisabled={pending}
            >
              <Label>{t("jev.model")}</Label>
              <Select.Trigger>
                <Select.Value>
                  {({ defaultChildren, isPlaceholder }) =>
                    isPlaceholder || !current ? (
                      current ? (
                        defaultChildren
                      ) : (
                        t("jev.sameAsBuilder")
                      )
                    ) : (
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate">{current.label}</span>
                        {current.internal ? <InternalBadge /> : null}
                      </span>
                    )
                  }
                </Select.Value>
                <Select.Indicator />
              </Select.Trigger>
              <Select.Popover>
                <ListBox>
                  <ListBox.Item key={SAME_AS_BUILDER} id={SAME_AS_BUILDER} textValue={t("jev.sameAsBuilder")}>
                    {t("jev.sameAsBuilder")}
                    <ListBox.ItemIndicator />
                  </ListBox.Item>
                  {models.map((item) => (
                    <ListBox.Item key={item.alias} id={item.alias} textValue={item.label}>
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate">{item.label}</span>
                        {item.internal ? <InternalBadge /> : null}
                      </span>
                      <ListBox.ItemIndicator />
                    </ListBox.Item>
                  ))}
                </ListBox>
              </Select.Popover>
              <Description>{t("jev.modelHint")}</Description>
            </Select>
          ) : null}
          <NumberField
            fullWidth
            value={review.rounds}
            onChange={(value) =>
              onReview({
                ...review,
                rounds: Number.isFinite(value)
                  ? Math.min(MAX_REVIEW_ROUNDS, Math.max(MIN_REVIEW_ROUNDS, Math.round(value)))
                  : DEFAULT_REVIEW_ROUNDS,
              })
            }
            minValue={MIN_REVIEW_ROUNDS}
            maxValue={MAX_REVIEW_ROUNDS}
            step={1}
            formatOptions={formats.number.integer}
            isDisabled={pending}
          >
            <Label>{t("jev.rounds")}</Label>
            <NumberField.Group>
              <NumberField.DecrementButton />
              <NumberField.Input />
              <NumberField.IncrementButton />
            </NumberField.Group>
            <Description>{t("jev.roundsHint", { min: MIN_REVIEW_ROUNDS, max: MAX_REVIEW_ROUNDS })}</Description>
          </NumberField>
        </div>
      ) : null}
      {review.enabled && canTestModels && tested ? (
        <ModelTestButton
          model={tested}
          isDisabled={pending}
          test={(chosen) => testFeatureModelAction({ feature: "mcp_builder", role: "jev", model: chosen })}
        />
      ) : null}
    </div>
  );
}
