"use client";

import { useState } from "react";
import {
  Button,
  Chip,
  Description,
  FieldError,
  Input,
  Label,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
} from "@heroui/react";
import { FlaskConical, Plus, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { MAX_PATTERNS, MAX_PATTERN_LENGTH } from "@/lib/rag/crawl/patterns";
import type { CrawlPatternType } from "@/types/knowledge-crawl";
import { patternRow, rowVerdict, testUrl, type CrawlDraft, type PatternRow, type TestVerdict } from "./crawl-form";

const PATTERN_TYPES: readonly CrawlPatternType[] = ["glob", "regex"];

const VERDICT_COLOR = {
  included: "success",
  excluded: "danger",
  not_included: "warning",
  out_of_scope: "warning",
  invalid: "default",
} as const satisfies Record<TestVerdict, "success" | "danger" | "warning" | "default">;

export function CrawlPatternList({
  kind,
  rows,
  onChange,
  isDisabled,
}: {
  kind: "include" | "exclude";
  rows: PatternRow[];
  onChange: (rows: PatternRow[]) => void;
  isDisabled?: boolean;
}) {
  const t = useTranslations("KnowledgeCrawl.patterns");

  function update(key: string, patch: Partial<PatternRow>) {
    onChange(rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  }

  return (
    <div className="space-y-2">
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">{t("label", { kind })}</p>
        <p className="text-xs text-muted">{t("hint", { kind })}</p>
      </div>
      {rows.map((row, index) => {
        const verdict = rowVerdict(row);
        const typed = row.value.trim().length > 0;
        return (
          <div key={row.key} className="flex flex-wrap items-start gap-2">
            <ToggleButtonGroup
              size="sm"
              selectionMode="single"
              disallowEmptySelection
              aria-label={t("type")}
              selectedKeys={[row.type]}
              isDisabled={isDisabled}
              onSelectionChange={(keys) => {
                const next = PATTERN_TYPES.find((type) => keys.has(type));
                if (next) update(row.key, { type: next });
              }}
            >
              {PATTERN_TYPES.map((type, position) => (
                <ToggleButton key={type} id={type}>
                  {position > 0 ? <ToggleButtonGroup.Separator /> : null}
                  {t("typeOption", { type })}
                </ToggleButton>
              ))}
            </ToggleButtonGroup>
            <TextField
              className="min-w-0 flex-1 basis-48"
              value={row.value}
              onChange={(value) => update(row.key, { value })}
              isInvalid={typed && !verdict.ok}
              isDisabled={isDisabled}
              maxLength={MAX_PATTERN_LENGTH}
              aria-label={t("value", { kind, position: index + 1 })}
            >
              <Input autoComplete="off" spellCheck={false} placeholder={t("placeholder", { type: row.type })} />
              {verdict.ok ? null : <FieldError>{t("error", { error: verdict.error })}</FieldError>}
            </TextField>
            <Button
              isIconOnly
              size="sm"
              variant="ghost"
              aria-label={t("remove")}
              isDisabled={isDisabled}
              onPress={() => onChange(rows.filter((item) => item.key !== row.key))}
            >
              <Trash2 size={14} aria-hidden />
            </Button>
          </div>
        );
      })}
      <Button
        size="sm"
        variant="secondary"
        isDisabled={isDisabled || rows.length >= MAX_PATTERNS}
        onPress={() => onChange([...rows, patternRow()])}
      >
        <Plus size={14} aria-hidden />
        {t("add")}
      </Button>
    </div>
  );
}

export function CrawlUrlTester({ draft }: { draft: CrawlDraft }) {
  const t = useTranslations("KnowledgeCrawl.tester");
  const [value, setValue] = useState("");
  const verdict = value.trim() ? testUrl(draft, value) : null;

  return (
    <div className="space-y-2">
      <TextField fullWidth value={value} onChange={setValue}>
        <Label>{t("label")}</Label>
        <Input autoComplete="off" spellCheck={false} placeholder={t("placeholder")} />
        <Description>{t("hint")}</Description>
      </TextField>
      {verdict ? (
        <div className="flex items-center gap-2" aria-live="polite">
          <FlaskConical size={14} className="text-muted" aria-hidden />
          <Chip size="sm" variant="soft" color={VERDICT_COLOR[verdict]}>
            {t("result", { verdict })}
          </Chip>
        </div>
      ) : null}
    </div>
  );
}
