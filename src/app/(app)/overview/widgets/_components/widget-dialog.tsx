"use client";

import { useState, useTransition } from "react";
import {
  Button,
  Description,
  FieldError,
  Input,
  Label,
  ListBox,
  Select,
  Switch,
  TextField,
  toast,
  type useOverlayState,
} from "@heroui/react";
import { Check, LayoutDashboard, Plus, X } from "lucide-react";
import { useTranslations } from "next-intl";
import ChoiceCards from "@/components/console/choice-cards";
import StepDialog from "@/components/console/step-dialog";
import { useErrorToast } from "@/components/console/use-error-toast";
import { EMBED_METRIC_SPECS, normalizeConfig, targetRequired } from "@/lib/embed/catalog";
import { EMBED_MAX_ORIGINS, normalizeOrigin } from "@/lib/embed/origins";
import { isActionFail } from "@/lib/http/action-result";
import { EMBED_TITLE_MAX } from "@/schemas/embed";
import {
  EMBED_LOCALES,
  EMBED_PERIODS,
  EMBED_SIZES,
  EMBED_THEMES,
  type EmbedMetric,
  type EmbedWidgetIssued,
  type EmbedWidgetsPayload,
} from "@/types/embed";
import { createEmbedWidgetAction, updateEmbedWidgetAction } from "../_action";
import WidgetPreview from "./widget-preview";
import { defaultDraft, draftInput, EXPIRY_DAYS, KEEP_EXPIRY, type WidgetDraft } from "./widget-view";

type Option = { id: string; label: string };

function OptionSelect({
  label,
  hint,
  value,
  options,
  onChange,
  isDisabled,
  placeholder,
}: {
  label: string;
  hint?: string;
  value: string | null;
  options: readonly Option[];
  onChange: (value: string) => void;
  isDisabled?: boolean;
  placeholder?: string;
}) {
  return (
    <Select
      fullWidth
      selectedKey={value}
      placeholder={placeholder}
      onSelectionChange={(key) => {
        if (key !== null) onChange(String(key));
      }}
      isDisabled={isDisabled}
    >
      <Label>{label}</Label>
      <Select.Trigger>
        <Select.Value />
        <Select.Indicator />
      </Select.Trigger>
      {hint ? <Description>{hint}</Description> : null}
      <Select.Popover>
        <ListBox aria-label={label}>
          {options.map((option) => (
            <ListBox.Item key={option.id} id={option.id} textValue={option.label}>
              {option.label}
              <ListBox.ItemIndicator />
            </ListBox.Item>
          ))}
        </ListBox>
      </Select.Popover>
    </Select>
  );
}

export type WidgetDialogMode = { kind: "create" } | { kind: "edit"; id: string; draft: WidgetDraft };

export default function WidgetDialog({
  state,
  mode,
  payload,
  onSaved,
  onIssued,
}: {
  state: ReturnType<typeof useOverlayState>;
  mode: WidgetDialogMode;
  payload: EmbedWidgetsPayload;
  onSaved: (payload: EmbedWidgetsPayload) => void;
  onIssued: (issued: EmbedWidgetIssued, draft: WidgetDraft) => void;
}) {
  const t = useTranslations("Embed");
  const showError = useErrorToast();
  const [pending, start] = useTransition();
  const [draft, setDraft] = useState<WidgetDraft>(() =>
    mode.kind === "edit" ? mode.draft : defaultDraft(payload.metrics[0] ?? "spend"),
  );
  const [origin, setOrigin] = useState("");
  const [originError, setOriginError] = useState<string | null>(null);
  const scope = payload.scope;
  const config = normalizeConfig(draft, scope);
  const spec = EMBED_METRIC_SPECS[config.metric];
  const needsTarget = targetRequired(config.metric, scope);
  const targetKind = spec.target;
  const targetOptions = needsTarget && targetKind ? payload.targets[targetKind] : [];
  const numberValid = payload.metrics.includes(config.metric) && (!needsTarget || Boolean(config.target));
  const metrics = mode.kind === "edit" && !payload.metrics.includes(draft.metric) ? [...payload.metrics, draft.metric] : payload.metrics;

  function update(patch: Partial<WidgetDraft>) {
    setDraft((current) => ({ ...current, ...patch }));
  }

  function chooseMetric(metric: EmbedMetric) {
    setDraft((current) => ({
      ...current,
      metric,
      target: EMBED_METRIC_SPECS[metric].target === EMBED_METRIC_SPECS[current.metric].target ? current.target : null,
    }));
  }

  function addOrigin() {
    const normalized = normalizeOrigin(origin);
    if (!normalized) {
      setOriginError(t("form.originInvalid"));
      return;
    }
    if (draft.origins.length >= EMBED_MAX_ORIGINS) {
      setOriginError(t("form.originsFull", { count: EMBED_MAX_ORIGINS }));
      return;
    }
    setOriginError(null);
    setOrigin("");
    if (!draft.origins.includes(normalized)) update({ origins: [...draft.origins, normalized] });
  }

  function submit(close: () => void) {
    const input = draftInput(draft, scope, Date.now());
    start(async () => {
      if (mode.kind === "edit") {
        const result = await updateEmbedWidgetAction({ ...input, id: mode.id });
        if (isActionFail(result)) {
          showError(result.error);
          return;
        }
        onSaved(result);
        toast(t("page.saved"), { variant: "success" });
        close();
        return;
      }
      const result = await createEmbedWidgetAction(input);
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onIssued(result, draft);
      close();
    });
  }

  const expiryOptions: Option[] = [
    ...(draft.expiresAt && mode.kind === "edit" ? [{ id: KEEP_EXPIRY, label: t("form.expiries", { days: KEEP_EXPIRY }) }] : []),
    ...EXPIRY_DAYS.map((days) => ({ id: String(days), label: t("form.expiries", { days: String(days) }) })),
  ];

  return (
    <StepDialog
      state={state}
      icon={LayoutDashboard}
      title={mode.kind === "edit" ? t("form.editTitle") : t("form.createTitle")}
      description={t("form.description")}
      size="xl"
      pending={pending}
      submitLabel={mode.kind === "edit" ? t("form.submitSave") : t("form.submitCreate")}
      submitIcon={mode.kind === "edit" ? <Check size={16} aria-hidden /> : <Plus size={16} aria-hidden />}
      onSubmit={submit}
      steps={[
        {
          id: "number",
          title: t("form.steps.number"),
          description: t("form.steps.numberHint"),
          isValid: numberValid,
          content: (
            <>
              <ChoiceCards
                label={t("form.metric")}
                value={config.metric}
                columns={2}
                isDisabled={pending}
                options={metrics.map((metric) => ({
                  id: metric,
                  label: t(`metrics.${metric}.label`),
                  hint: t(`metrics.${metric}.hint`),
                }))}
                onChange={chooseMetric}
              />
              {spec.periodic ? (
                <OptionSelect
                  label={t("form.period")}
                  value={config.period}
                  isDisabled={pending}
                  options={EMBED_PERIODS.map((period) => ({ id: period, label: t(`periods.${period}`) }))}
                  onChange={(period) => update({ period: EMBED_PERIODS.find((item) => item === period) ?? "today" })}
                />
              ) : null}
              {needsTarget && targetKind ? (
                <OptionSelect
                  label={t(targetKind === "company" ? "form.company" : "form.account")}
                  hint={t(targetKind === "company" ? "form.companyHint" : "form.accountHint")}
                  placeholder={t("form.choose")}
                  value={config.target}
                  isDisabled={pending}
                  options={targetOptions}
                  onChange={(target) => update({ target })}
                />
              ) : null}
              {numberValid ? <WidgetPreview config={config} /> : null}
            </>
          ),
        },
        {
          id: "look",
          title: t("form.steps.look"),
          description: t("form.steps.lookHint"),
          optional: true,
          content: (
            <>
              <TextField
                fullWidth
                value={draft.title}
                onChange={(title) => update({ title })}
                maxLength={EMBED_TITLE_MAX}
                isDisabled={pending}
              >
                <Label>{t("form.title")}</Label>
                <Input placeholder={t(`metrics.${config.metric}.label`)} />
                <Description>{t("form.titleHint")}</Description>
              </TextField>
              <ChoiceCards
                label={t("form.size")}
                value={config.size}
                columns={2}
                isDisabled={pending}
                options={EMBED_SIZES.map((size) => ({
                  id: size,
                  label: t(`form.sizes.${size}.label`),
                  hint: t(`form.sizes.${size}.hint`),
                }))}
                onChange={(size) => update({ size })}
              />
              <div className="grid gap-4 sm:grid-cols-2">
                <OptionSelect
                  label={t("form.visual")}
                  value={config.visual}
                  isDisabled={pending}
                  options={spec.visuals.map((visual) => ({ id: visual, label: t("form.visuals", { visual }) }))}
                  onChange={(visual) => update({ visual: spec.visuals.find((item) => item === visual) ?? "none" })}
                />
                <OptionSelect
                  label={t("form.theme")}
                  value={config.theme}
                  isDisabled={pending}
                  options={EMBED_THEMES.map((theme) => ({ id: theme, label: t("form.themes", { theme }) }))}
                  onChange={(theme) => update({ theme: EMBED_THEMES.find((item) => item === theme) ?? "auto" })}
                />
                <OptionSelect
                  label={t("form.locale")}
                  value={config.locale}
                  isDisabled={pending}
                  options={EMBED_LOCALES.map((locale) => ({ id: locale, label: t("form.locales", { locale }) }))}
                  onChange={(locale) => update({ locale: EMBED_LOCALES.find((item) => item === locale) ?? "auto" })}
                />
              </div>
              <Switch isSelected={draft.transparent} onChange={(transparent) => update({ transparent })} isDisabled={pending}>
                <Switch.Content>
                  <Switch.Control>
                    <Switch.Thumb />
                  </Switch.Control>
                  <Label>{t("form.transparent")}</Label>
                </Switch.Content>
                <Description>{t("form.transparentHint")}</Description>
              </Switch>
              {numberValid ? <WidgetPreview config={config} /> : null}
            </>
          ),
        },
        {
          id: "access",
          title: t("form.steps.access"),
          description: t("form.steps.accessHint"),
          optional: true,
          content: (
            <>
              <div className="space-y-2">
                <div className="flex items-start gap-2">
                  <TextField
                    fullWidth
                    value={origin}
                    onChange={(value) => {
                      setOrigin(value);
                      setOriginError(null);
                    }}
                    isInvalid={Boolean(originError)}
                    isDisabled={pending}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter") return;
                      event.preventDefault();
                      addOrigin();
                    }}
                  >
                    <Label>{t("form.origins")}</Label>
                    <Input placeholder={t("form.originPlaceholder")} inputMode="url" autoComplete="off" spellCheck={false} />
                    <Description>{t("form.originsHint")}</Description>
                    <FieldError>{originError}</FieldError>
                  </TextField>
                  <Button variant="secondary" className="mt-6 shrink-0" onPress={addOrigin} isDisabled={pending || !origin.trim()}>
                    <Plus size={14} aria-hidden />
                    {t("form.addOrigin")}
                  </Button>
                </div>
                {draft.origins.length ? (
                  <ul className="flex flex-wrap gap-2" aria-label={t("form.origins")}>
                    {draft.origins.map((item) => (
                      <li key={item} className="flex min-w-0 items-center gap-1 rounded-lg bg-default py-1 pr-1 pl-3">
                        <code className="font-mono text-xs break-all text-foreground">{item}</code>
                        <Button
                          isIconOnly
                          size="sm"
                          variant="ghost"
                          aria-label={t("form.removeOrigin", { origin: item })}
                          isDisabled={pending}
                          onPress={() => update({ origins: draft.origins.filter((entry) => entry !== item) })}
                        >
                          <X size={14} aria-hidden />
                        </Button>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
              <OptionSelect
                label={t("form.expiry")}
                value={draft.expiry}
                isDisabled={pending}
                options={expiryOptions}
                onChange={(expiry) => update({ expiry })}
              />
            </>
          ),
        },
      ]}
    />
  );
}
