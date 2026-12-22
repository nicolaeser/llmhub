"use client";

import { useTranslations } from "next-intl";
import { hasPlaceholder, presetEndpoint, S3_ADDRESSING, S3_PRESETS, s3Preset } from "@/lib/s3/presets";
import type { S3PresetId, S3Settings } from "@/types/s3";
import OptionSelect from "./option-select";
import { SettingText } from "./setting-fields";

type StorageTarget = Omit<S3Settings, "public_base_url">;

export default function StorageFields({
  value,
  onChange,
  isDisabled,
  prefixPlaceholder,
}: {
  value: StorageTarget;
  onChange: (patch: Partial<StorageTarget>) => void;
  isDisabled: boolean;
  prefixPlaceholder: string;
}) {
  const t = useTranslations("Settings.storage");
  const preset = s3Preset(value.preset);

  function pickPreset(id: S3PresetId) {
    const next = s3Preset(id);
    onChange({ preset: id, region: next.region, endpoint: presetEndpoint(next, next.region), addressing: next.addressing });
  }

  function changeRegion(region: string) {
    const templated = preset.endpoint.includes("{region}") && value.endpoint === presetEndpoint(preset, value.region);
    onChange({ region, ...(templated ? { endpoint: presetEndpoint(preset, region) } : {}) });
  }

  return (
    <>
      <div className="grid gap-4 md:grid-cols-2 md:items-start">
        <OptionSelect
          label={t("preset")}
          value={value.preset}
          options={S3_PRESETS.map((item) => ({
            id: item.id,
            label: t("presets.name", { id: item.id }),
            description: t("presets.note", { id: item.id }),
          }))}
          onChange={pickPreset}
          isDisabled={isDisabled}
          description={t("presets.note", { id: value.preset })}
        />
        <SettingText
          label={t("field", { field: "bucket" })}
          value={value.bucket}
          onChange={(bucket) => onChange({ bucket })}
          isDisabled={isDisabled}
          hint={t("bucketHint")}
        />
        <SettingText
          label={t("field", { field: "region" })}
          value={value.region}
          onChange={changeRegion}
          isDisabled={isDisabled}
          placeholder={preset.region}
        />
        <SettingText
          label={t("field", { field: "endpoint" })}
          value={value.endpoint}
          onChange={(endpoint) => onChange({ endpoint })}
          isDisabled={isDisabled}
          placeholder={presetEndpoint(preset, value.region) || "https://s3.example.com"}
          hint={hasPlaceholder(value.endpoint) ? t("endpointPlaceholder") : t("endpointHint")}
        />
        <SettingText
          label={t("field", { field: "prefix" })}
          value={value.prefix}
          onChange={(prefix) => onChange({ prefix })}
          isDisabled={isDisabled}
          placeholder={prefixPlaceholder}
        />
        <OptionSelect
          label={t("field", { field: "addressing" })}
          value={value.addressing}
          options={S3_ADDRESSING.map((mode) => ({
            id: mode,
            label: t("addressing", { mode: mode.replace("-", "_") }),
            description: t("addressingHint", { mode: mode.replace("-", "_") }),
          }))}
          onChange={(addressing) => onChange({ addressing })}
          isDisabled={isDisabled}
        />
      </div>
      {preset.docs ? (
        <a href={preset.docs} target="_blank" rel="noreferrer noopener" className="text-sm font-medium text-accent">
          {t("presets.docs", { id: value.preset })}
        </a>
      ) : null}
    </>
  );
}
