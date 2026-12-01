"use client";

import { useState, useTransition } from "react";
import {
  Alert,
  Button,
  Description,
  Disclosure,
  FieldError,
  Input,
  InputGroup,
  Label,
  ListBox,
  NumberField,
  Select,
  Separator,
  Spinner,
  Switch,
  TextField,
  toast,
  useOverlayState,
} from "@heroui/react";
import { Globe, Link2, ScanSearch } from "lucide-react";
import { useTranslations } from "next-intl";
import ChoiceCards from "@/components/console/choice-cards";
import FormDialog from "@/components/console/form-dialog";
import { useErrorToast } from "@/components/console/use-error-toast";
import { formats } from "@/i18n/formats";
import { isActionFail } from "@/lib/http/action-result";
import { CRAWL_MODES, MAX_CRAWL_DEPTH, MAX_CRAWL_URLS, MAX_SOURCE_NAME } from "@/schemas/knowledge-crawl";
import type { KnowledgeSourceEditProps } from "@/types/knowledge";
import type { CrawlMode, CrawlPreview } from "@/types/knowledge-crawl";
import { createCrawlSourceAction, previewCrawlSourceAction, updateCrawlSourceAction } from "../_action";
import {
  draftConfig,
  draftUrl,
  initialDraft,
  patternsValid,
  previewKey,
  targetKey,
  type CrawlDraft,
  type RefreshSchedule,
} from "./crawl-form";
import { CrawlPatternList, CrawlUrlTester } from "./crawl-patterns";
import { CrawlNotices, CrawlRecognizedCard } from "./crawl-recognized";
import FolderPicker from "./folder-picker";

const SCHEDULES: readonly RefreshSchedule[] = ["daily", "weekly", "monthly"];
const URL_ERRORS = new Set(["CRAWL_URL_INVALID", "CRAWL_URL_BLOCKED", "CRAWL_UNREACHABLE"]);

type Checked = { preview: CrawlPreview; target: string; key: string };

function SwitchRow({
  label,
  hint,
  isSelected,
  onChange,
  isDisabled,
}: {
  label: string;
  hint: string;
  isSelected: boolean;
  onChange: (value: boolean) => void;
  isDisabled?: boolean;
}) {
  return (
    <Switch isSelected={isSelected} onChange={onChange} isDisabled={isDisabled}>
      <Switch.Content>
        <Switch.Control>
          <Switch.Thumb />
        </Switch.Control>
        <Label>{label}</Label>
      </Switch.Content>
      <Description>{hint}</Description>
    </Switch>
  );
}

export default function CrawlDialog({
  storeId,
  folders,
  folderId,
  isOpen,
  onOpenChange,
  onSourceSaved,
  source,
}: KnowledgeSourceEditProps) {
  const t = useTranslations("KnowledgeCrawl");
  const tError = useTranslations("Error");
  const showError = useErrorToast();
  const state = useOverlayState({ isOpen, onOpenChange });
  const [draft, setDraft] = useState<CrawlDraft>(() => initialDraft(source, folderId));
  const [wasOpen, setWasOpen] = useState(isOpen);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [urlError, setUrlError] = useState("");
  const [checking, startCheck] = useTransition();
  const [saving, startSave] = useTransition();

  if (isOpen !== wasOpen) {
    setWasOpen(isOpen);
    if (isOpen) {
      setDraft(initialDraft(source, folderId));
      setChecked(null);
      setUrlError("");
    }
  }

  const editing = source !== null;
  const pending = saving;
  const normalized = draftUrl(draft);
  const typed = draft.url.trim().length > 0;
  const target = targetKey(draft);
  const recognized = checked && checked.target === target ? checked : null;
  const stale = Boolean(recognized && recognized.key !== previewKey(draft));
  const crawls = draft.mode !== "single";
  const canSave = Boolean(normalized) && patternsValid(draft);

  function patch(next: Partial<CrawlDraft>) {
    setDraft((current) => ({ ...current, ...next }));
  }

  function changeUrl(url: string) {
    setUrlError("");
    patch({ url });
  }

  function check() {
    const config = draftConfig(draft);
    if (!config) return;
    const key = previewKey(draft);
    const at = targetKey(draft);
    startCheck(async () => {
      const result = await previewCrawlSourceAction({
        storeId,
        mode: config.mode,
        url: config.url,
        maxUrls: config.maxUrls,
        include: config.include,
        exclude: config.exclude,
        respectRobots: config.respectRobots,
        includeSubdomains: config.includeSubdomains,
      });
      if (isActionFail(result)) {
        if (URL_ERRORS.has(result.error)) setUrlError(result.error);
        else showError(result.error);
        return;
      }
      setChecked({ preview: result, target: at, key });
    });
  }

  function save(close: () => void) {
    const config = draftConfig(draft);
    if (!config || !patternsValid(draft)) return;
    const fields = {
      folderId: draft.folderId,
      name: draft.name.trim(),
      config,
      schedule: draft.autoRefresh ? draft.schedule : "manual",
      autoRemove: draft.autoRemove,
      autoDiscover: draft.autoDiscover,
    };
    startSave(async () => {
      const result = source
        ? await updateCrawlSourceAction({ id: source.id, ...fields })
        : await createCrawlSourceAction({ storeId, ...fields });
      if (isActionFail(result)) {
        if (URL_ERRORS.has(result.error)) setUrlError(result.error);
        else showError(result.error);
        return;
      }
      onSourceSaved(result);
      toast(t("saved", { editing: String(editing) }), { variant: "success" });
      close();
    });
  }

  const modeOptions = CRAWL_MODES.map((mode) => ({ id: mode, label: t("mode.option", { mode }), hint: t("mode.hint", { mode }) }));

  return (
    <FormDialog
      state={state}
      icon={Globe}
      size="lg"
      title={t("title", { editing: String(editing) })}
      description={t("description")}
      submitLabel={editing ? t("submitEdit") : t("submit", { mode: draft.mode })}
      submitIcon={<Globe size={16} aria-hidden />}
      pending={pending}
      isSubmitDisabled={!canSave}
      onSubmit={save}
    >
      <ChoiceCards<CrawlMode>
        label={t("mode.label")}
        value={draft.mode}
        options={modeOptions}
        onChange={(mode) => patch({ mode })}
        isDisabled={pending}
      />
      {recognized ? (
        <CrawlRecognizedCard
          preview={recognized.preview}
          mode={draft.mode}
          stale={stale}
          pending={checking || pending}
          onChange={() => setChecked(null)}
          onRecheck={check}
        />
      ) : (
        <div className="flex flex-wrap items-start gap-2">
          <TextField
            className="min-w-0 flex-1 basis-64"
            value={draft.url}
            onChange={changeUrl}
            isDisabled={pending}
            isInvalid={(typed && !normalized) || Boolean(urlError)}
            isRequired
          >
            <Label>{t("url.label", { mode: draft.mode })}</Label>
            <InputGroup fullWidth>
              <InputGroup.Prefix>
                <Link2 size={16} aria-hidden />
              </InputGroup.Prefix>
              <InputGroup.Input placeholder={t("url.placeholder")} autoComplete="off" spellCheck={false} inputMode="url" />
            </InputGroup>
            <Description>{t("url.hint", { mode: draft.mode })}</Description>
            <FieldError>{urlError ? tError("code", { code: urlError }) : t("url.invalid")}</FieldError>
          </TextField>
          <Button className="sm:mt-6" variant="secondary" isDisabled={!normalized || pending} isPending={checking} onPress={check}>
            {({ isPending }) => (
              <>
                {isPending ? <Spinner color="current" size="sm" /> : <ScanSearch size={16} aria-hidden />}
                {t("url.check")}
              </>
            )}
          </Button>
        </div>
      )}
      {recognized ? <CrawlNotices preview={recognized.preview} mode={draft.mode} maxUrls={draft.maxUrls} /> : null}
      <Alert status="default">
        <Alert.Indicator />
        <Alert.Content>
          <Alert.Description>{t("url.public")}</Alert.Description>
        </Alert.Content>
      </Alert>
      <FolderPicker
        label={t("folder")}
        rootLabel={t("folderRoot")}
        folders={folders}
        value={draft.folderId}
        onChange={(next) => patch({ folderId: next })}
        isDisabled={pending}
      />
      {crawls ? (
        <>
          <NumberField
            fullWidth
            value={draft.maxUrls}
            onChange={(value) => patch({ maxUrls: Number.isFinite(value) ? Math.min(MAX_CRAWL_URLS, Math.max(1, Math.round(value))) : 1 })}
            minValue={1}
            maxValue={MAX_CRAWL_URLS}
            formatOptions={formats.number.integer}
            isDisabled={pending}
          >
            <Label>{t("maxUrls")}</Label>
            <NumberField.Group>
              <NumberField.DecrementButton />
              <NumberField.Input />
              <NumberField.IncrementButton />
            </NumberField.Group>
            <Description>{t("maxUrlsHint", { mode: draft.mode, max: MAX_CRAWL_URLS })}</Description>
          </NumberField>
          <CrawlPatternList kind="include" rows={draft.include} onChange={(include) => patch({ include })} isDisabled={pending} />
          <CrawlPatternList kind="exclude" rows={draft.exclude} onChange={(exclude) => patch({ exclude })} isDisabled={pending} />
          {draft.include.length || draft.exclude.length ? <CrawlUrlTester draft={draft} /> : null}
        </>
      ) : null}
      <Separator />
      <SwitchRow
        label={t("autoRefresh")}
        hint={t("autoRefreshHint", { mode: draft.mode })}
        isSelected={draft.autoRefresh}
        onChange={(autoRefresh) => patch({ autoRefresh })}
        isDisabled={pending}
      />
      {draft.autoRefresh ? (
        <Select
          fullWidth
          selectedKey={draft.schedule}
          onSelectionChange={(key) => {
            const next = SCHEDULES.find((schedule) => schedule === String(key));
            if (next) patch({ schedule: next });
          }}
          isDisabled={pending}
        >
          <Label>{t("frequency")}</Label>
          <Select.Trigger>
            <Select.Value />
            <Select.Indicator />
          </Select.Trigger>
          <Select.Popover>
            <ListBox aria-label={t("frequency")}>
              {SCHEDULES.map((schedule) => (
                <ListBox.Item key={schedule} id={schedule} textValue={t("schedule", { schedule })}>
                  {t("schedule", { schedule })}
                  <ListBox.ItemIndicator />
                </ListBox.Item>
              ))}
            </ListBox>
          </Select.Popover>
        </Select>
      ) : null}
      <SwitchRow
        label={t("autoRemove")}
        hint={t("autoRemoveHint", { mode: draft.mode })}
        isSelected={draft.autoRemove}
        onChange={(autoRemove) => patch({ autoRemove })}
        isDisabled={pending}
      />
      {crawls ? (
        <SwitchRow
          label={t("autoDiscover")}
          hint={t("autoDiscoverHint", { mode: draft.mode })}
          isSelected={draft.autoDiscover}
          onChange={(autoDiscover) => patch({ autoDiscover })}
          isDisabled={pending}
        />
      ) : null}
      <Disclosure>
        <Disclosure.Heading>
          <Disclosure.Trigger className="flex w-full items-center justify-between gap-2 text-sm text-muted">
            {t("advanced")}
            <Disclosure.Indicator />
          </Disclosure.Trigger>
        </Disclosure.Heading>
        <Disclosure.Content>
          <Disclosure.Body className="flex flex-col gap-4 pt-3">
            <TextField fullWidth value={draft.name} onChange={(name) => patch({ name })} maxLength={MAX_SOURCE_NAME} isDisabled={pending}>
              <Label>{t("name")}</Label>
              <Input autoComplete="off" placeholder={normalized ? normalized.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "") : ""} />
              <Description>{t("nameHint")}</Description>
            </TextField>
            <SwitchRow
              label={t("respectRobots")}
              hint={t("respectRobotsHint")}
              isSelected={draft.respectRobots}
              onChange={(respectRobots) => patch({ respectRobots })}
              isDisabled={pending}
            />
            {crawls ? (
              <SwitchRow
                label={t("subdomains")}
                hint={t("subdomainsHint")}
                isSelected={draft.includeSubdomains}
                onChange={(includeSubdomains) => patch({ includeSubdomains })}
                isDisabled={pending}
              />
            ) : null}
            {draft.mode === "site" ? (
              <NumberField
                fullWidth
                value={draft.maxDepth}
                onChange={(value) => patch({ maxDepth: Number.isFinite(value) ? Math.min(MAX_CRAWL_DEPTH, Math.max(0, Math.round(value))) : 0 })}
                minValue={0}
                maxValue={MAX_CRAWL_DEPTH}
                formatOptions={formats.number.integer}
                isDisabled={pending}
              >
                <Label>{t("depth")}</Label>
                <NumberField.Group>
                  <NumberField.DecrementButton />
                  <NumberField.Input />
                  <NumberField.IncrementButton />
                </NumberField.Group>
                <Description>{t("depthHint")}</Description>
              </NumberField>
            ) : null}
          </Disclosure.Body>
        </Disclosure.Content>
      </Disclosure>
    </FormDialog>
  );
}
