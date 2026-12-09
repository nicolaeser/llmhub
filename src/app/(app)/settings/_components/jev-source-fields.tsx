"use client";

import { useState, useTransition, type ReactNode } from "react";
import { Alert, Button, Chip, Description, Input, Label, Spinner, TextField } from "@heroui/react";
import { FlaskConical } from "lucide-react";
import { useTranslations } from "next-intl";
import ChoiceCards from "@/components/console/choice-cards";
import { internalAliases, modelPickerItem } from "@/components/console/model-test";
import SearchSelect from "@/components/console/search-select";
import { useErrorToast } from "@/components/console/use-error-toast";
import { JEV_SOURCES, jevEndpointFor } from "@/lib/gateway/catalog/jev-source";
import { DEFAULT_JEV_MODEL } from "@/lib/gateway/catalog/model-catalog";
import { isActionFail } from "@/lib/http/action-result";
import type { JevConnectionTest, JevSource } from "@/types/model-catalog";
import type { CatalogSettingsDraft, CatalogSettingsView } from "@/types/settings";
import { testJevConnectionAction } from "../_action";
import { SettingSwitch, SettingText } from "./setting-fields";

type JevDraft = CatalogSettingsDraft["catalog_jev"];

function trimmedBase(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

export function jevDraftState(draft: JevDraft, view: CatalogSettingsView) {
  const storedBase = trimmedBase(view.settings.catalog_jev.base_url);
  const keyStored = view.jevKeySet && !draft.clear_api_key;
  const keyTyped = Boolean(draft.api_key.trim());
  const base = trimmedBase(draft.base_url);
  const keyBase = draft.source === "custom" ? base : draft.source === "system_one" ? "" : storedBase;
  const keyMoves = draft.source !== "provider" && keyStored && !keyTyped && keyBase !== storedBase;
  const aliasRoutable = view.models.some((model) => model.alias === draft.alias);
  const ready =
    draft.source === "system_one"
      ? keyTyped || (keyStored && !keyMoves)
      : draft.source === "custom"
        ? Boolean(base) && !keyMoves
        : Boolean(draft.alias) && aliasRoutable;
  return { keyStored, keyMoves, ready };
}

export default function JevSourceFields({
  draft,
  view,
  isDisabled,
  onChange,
}: {
  draft: JevDraft;
  view: CatalogSettingsView;
  isDisabled: boolean;
  onChange: (patch: Partial<JevDraft>) => void;
}) {
  const t = useTranslations("Settings.catalog.jev");
  const showError = useErrorToast();
  const [result, setResult] = useState<JevConnectionTest | null>(null);
  const [testing, startTest] = useTransition();
  const { keyStored, keyMoves, ready } = jevDraftState(draft, view);
  const internal = internalAliases(view.models);
  const providers = view.jevProviders[draft.alias] ?? [];
  const aliasItems = view.models
    .filter((model) => model.role === "chat" || model.alias === draft.alias)
    .map((model) => {
      const item = modelPickerItem(model, internal);
      const servedBy = (view.jevProviders[model.alias] ?? []).join(", ");
      return { ...item, detail: [item.detail, servedBy].filter(Boolean).join(" · ") || undefined };
    });
  const endpoint = jevEndpointFor(draft.source === "custom" ? draft.base_url : "");
  const options = JEV_SOURCES.map((id) => ({ id, label: t(`sources.${id}.label`), hint: t(`sources.${id}.hint`) }));
  const code = (chunks: ReactNode) => <code className="break-all font-mono text-xs">{chunks}</code>;

  function pickSource(source: JevSource) {
    setResult(null);
    onChange({ source });
  }

  function test() {
    startTest(async () => {
      const next = await testJevConnectionAction(draft);
      if (isActionFail(next)) {
        setResult(null);
        showError(next.error);
        return;
      }
      setResult(next);
    });
  }

  const keyField = view.canManage ? (
    <div className="space-y-3">
      <TextField
        fullWidth
        type="password"
        value={draft.api_key}
        onChange={(api_key) => onChange({ api_key, clear_api_key: false })}
        isDisabled={isDisabled}
        isRequired={draft.source === "system_one"}
      >
        <Label>{t("apiKey")}</Label>
        <Input autoComplete="off" placeholder={t("apiKeyState", { set: keyStored && !keyMoves ? "true" : "false" })} />
        <Description>{t("apiKeyHint", { source: draft.source })}</Description>
      </TextField>
      {view.jevKeySet ? (
        <Button
          size="sm"
          variant={draft.clear_api_key ? "secondary" : "danger-soft"}
          isDisabled={isDisabled}
          onPress={() =>
            onChange({
              clear_api_key: !draft.clear_api_key,
              api_key: "",
              enabled: draft.clear_api_key ? draft.enabled : draft.source === "system_one" ? false : draft.enabled,
            })
          }
        >
          {draft.clear_api_key ? t("keepKey") : t("clearKey")}
        </Button>
      ) : null}
    </div>
  ) : null;

  return (
    <div className="flex flex-col gap-4">
      <ChoiceCards
        label={t("source")}
        description={t("sourceHint")}
        value={draft.source}
        options={options}
        onChange={pickSource}
        isDisabled={isDisabled}
      />
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Chip size="sm" variant="soft" color={ready ? "success" : "warning"}>
          {t("readiness", { ready: ready ? "true" : "false" })}
        </Chip>
        <span className="min-w-0 break-words text-muted">
          {draft.source === "provider"
            ? t("routeProvider", { alias: draft.alias || "none", providers: providers.join(", ") || "none" })
            : t.rich("routeEndpoint", { url: endpoint, code })}
        </span>
      </div>

      {draft.source === "provider" ? (
        <SearchSelect
          label={t("alias")}
          description={aliasItems.length ? t("aliasHint") : t("aliasEmpty")}
          placeholder={t("aliasPlaceholder")}
          items={aliasItems}
          value={draft.alias}
          onChange={(alias) => onChange({ alias })}
          isDisabled={isDisabled || !aliasItems.length}
          isRequired
        />
      ) : (
        <div className="grid gap-4 md:grid-cols-2 md:items-start">
          {draft.source === "custom" ? (
            <>
              <SettingText
                label={t("baseUrl")}
                value={draft.base_url}
                onChange={(base_url) => onChange({ base_url })}
                isDisabled={isDisabled}
                placeholder="https://jev.example.com"
                hint={t("baseUrlHint")}
              />
              <SettingSwitch
                label={t("internal")}
                isSelected={draft.internal}
                onChange={(value) => onChange({ internal: value })}
                isDisabled={isDisabled}
                hint={t("internalHint")}
              />
            </>
          ) : null}
          <SettingText
            label={t("model")}
            value={draft.model}
            onChange={(model) => onChange({ model })}
            isDisabled={isDisabled}
            placeholder={DEFAULT_JEV_MODEL}
            hint={t("modelHint", { source: draft.source })}
          />
          {keyField}
        </div>
      )}

      {keyMoves ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content className="min-w-0">
            <Alert.Title>{t("keyMovesTitle")}</Alert.Title>
            <Alert.Description>{t("keyMoves")}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}

      {view.canManage ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="secondary" isPending={testing} isDisabled={isDisabled || !ready} onPress={test}>
              {({ isPending }) => (
                <>
                  {isPending ? <Spinner color="current" size="sm" /> : <FlaskConical size={14} aria-hidden />}
                  {t("test.run")}
                </>
              )}
            </Button>
            <span className="text-xs text-muted">{t("test.hint", { source: draft.source })}</span>
          </div>
          {result ? (
            <Alert status={result.answered ? "success" : "danger"}>
              <Alert.Indicator />
              <Alert.Content className="min-w-0">
                <Alert.Title>{t("test.title", { ok: result.answered ? "true" : "false" })}</Alert.Title>
                <Alert.Description className="break-words">
                  {result.answered
                    ? t("test.ok", {
                        model: result.model,
                        ms: result.latencyMs,
                        choice: result.answer?.alias ?? "none",
                        confidence: result.answer?.confidence ?? 0,
                      })
                    : t("test.failed", {
                        model: result.model,
                        code: result.code || "JEV_FAILED",
                        status: result.status ? String(result.status) : "none",
                        ms: result.latencyMs,
                      })}
                </Alert.Description>
              </Alert.Content>
            </Alert>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
