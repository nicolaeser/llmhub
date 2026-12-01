"use client";

import { useState, useTransition } from "react";
import {
  Alert,
  buttonVariants,
  Button,
  Description,
  FieldError,
  Input,
  Label,
  NumberField,
  Separator,
  TextField,
  toast,
  type useOverlayState,
} from "@heroui/react";
import { ArrowUpRight, Library, RefreshCw } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import ModelTestButton, { internalAliases, modelPickerItem } from "@/components/console/model-test";
import SearchSelect from "@/components/console/search-select";
import { choicesForRole, type ModelRole } from "@/lib/models/model-role";
import { createKnowledgeAction, listKnowledgeModelsAction, testFeatureModelAction, updateKnowledgeAction } from "../_action";
import { Link } from "@/i18n/routing";
import { formats } from "@/i18n/formats";
import { isActionFail } from "@/lib/http/action-result";
import { MAX_CHUNK_TOKENS, MAX_STORAGE_LIMIT_MB, MIN_CHUNK_TOKENS } from "@/schemas/rag";
import { useClock } from "@/lib/hooks/use-clock";
import { expiryPreview } from "./store-expiry";
import type { FeatureModelChoice } from "@/types/models";
import type { KnowledgeCompany, KnowledgeProject, VectorStoreDefaults, VectorStoreView } from "@/types/rag";
import { useErrorToast } from "@/components/console/use-error-toast";
import FormDialog from "@/components/console/form-dialog";
import StepDialog from "@/components/console/step-dialog";
import { InternalBadge } from "@/components/console/subscription-badge";

const DEFAULT_KEY = ":default";
const WHOLE_COMPANY_KEY = ":company";
const DEFAULT_CHUNK_TOKENS = 800;
const DEFAULT_OVERLAP_TOKENS = 400;
const MAX_DIMENSIONS = 8192;
const MAX_EXPIRY_DAYS = 365;

function isWhole(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max;
}

export default function StoreDialog({
  state,
  editing,
  companies,
  projects,
  defaults,
  models,
  canTestModels,
  canOpenCatalog = false,
  initialCompany,
  defaultStoreLimitMb,
  onSaved,
}: {
  state: ReturnType<typeof useOverlayState>;
  editing: VectorStoreView | null;
  companies: KnowledgeCompany[];
  projects: KnowledgeProject[];
  defaults: VectorStoreDefaults;
  models: FeatureModelChoice[];
  canTestModels: boolean;
  canOpenCatalog?: boolean;
  initialCompany: string;
  defaultStoreLimitMb: number | null;
  onSaved: (store: VectorStoreView) => void;
}) {
  const t = useTranslations("Knowledge");
  const format = useFormatter();
  const now = useClock(60_000);
  const showError = useErrorToast();
  const [orgId, setOrgId] = useState(
    () => initialCompany || (companies.length === 1 ? companies[0].id : ""),
  );
  const [projectId, setProjectId] = useState("");
  const [name, setName] = useState(editing?.name ?? "");
  const [description, setDescription] = useState(editing?.description ?? "");
  const [embeddingModel, setEmbeddingModel] = useState("");
  const [dimensions, setDimensions] = useState(0);
  const [rerankModel, setRerankModel] = useState(editing?.rerankModel ?? "");
  const [ocrModel, setOcrModel] = useState(editing?.ocrModel ?? "");
  const [chunk, setChunk] = useState(DEFAULT_CHUNK_TOKENS);
  const [overlap, setOverlap] = useState(DEFAULT_OVERLAP_TOKENS);
  const [expiry, setExpiry] = useState(editing?.expiresAfterDays ?? Number.NaN);
  const [storageLimit, setStorageLimit] = useState(editing?.storageLimitMb ?? Number.NaN);
  const [pending, start] = useTransition();
  const [choices, setChoices] = useState(models);
  const [rechecking, startRecheck] = useTransition();

  const mode = editing ? "edit" : "create";
  const maxOverlap = Math.floor((Number.isFinite(chunk) ? chunk : DEFAULT_CHUNK_TOKENS) / 2);
  const nameValid = name.trim().length > 0;
  const embeddingValid = Boolean(editing || embeddingModel || defaults.embedding_model);
  const chunkValid = isWhole(chunk, MIN_CHUNK_TOKENS, MAX_CHUNK_TOKENS);
  const overlapValid = isWhole(overlap, 0, maxOverlap);
  const valid = nameValid && (editing !== null || (Boolean(orgId) && embeddingValid && chunkValid && overlapValid));
  const companyProjects = projects.filter((project) => project.orgId === orgId);

  const internal = internalAliases(choices);
  const embeddingChoices = choicesForRole(choices, "embedding", embeddingModel);
  const noEmbedding = !editing && !defaults.embedding_model && embeddingChoices.length === 0;

  function recheckModels() {
    startRecheck(async () => {
      const result = await listKnowledgeModelsAction();
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      setChoices(result.models);
      if (!choicesForRole(result.models, "embedding").length) toast(t("dialog.stillNoEmbedding"));
    });
  }

  function modelItems(role: ModelRole, current: string, fallback: string) {
    return [
      {
        id: DEFAULT_KEY,
        label: t("dialog.modelDefault", { hasDefault: fallback ? "true" : "false", alias: fallback }),
        badge: internal.has(fallback) ? <InternalBadge /> : undefined,
      },
      ...choicesForRole(choices, role, current).map((model) => modelPickerItem(model, internal)),
    ];
  }

  function testButton(role: "embedding" | "ocr" | "rerank", model: string, fallback: string) {
    if (!canTestModels) return null;
    return (
      <ModelTestButton
        model={model}
        isDisabled={pending || !(model || fallback)}
        test={(chosen) => testFeatureModelAction({ feature: "knowledge", role, model: chosen })}
      />
    );
  }

  const pickModel = (key: string) => (key === DEFAULT_KEY ? "" : key);
  const expiresAfterDays = Number.isNaN(expiry) ? null : expiry;
  const storageLimitMb = Number.isNaN(storageLimit) ? null : storageLimit;
  const expiresOn = expiryPreview(editing, expiresAfterDays, now);

  function save(close: () => void) {
    start(async () => {
      const result = editing
        ? await updateKnowledgeAction({
            id: editing.id,
            name,
            description,
            rerankModel,
            ocrModel,
            expiresAfterDays,
            storageLimitMb,
          })
        : await createKnowledgeAction({
            orgId,
            projectId: projectId || null,
            name,
            description,
            embeddingModel,
            embeddingDimensions: Number.isNaN(dimensions) ? 0 : dimensions,
            rerankModel,
            ocrModel,
            chunkMaxTokens: chunk,
            chunkOverlapTokens: overlap,
            expiresAfterDays,
            storageLimitMb,
          });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onSaved(result.store);
      toast(t("toasts.saved", { mode }), { variant: "success" });
      close();
    });
  }

  const ownerFields = (
    <>
      <SearchSelect
        isRequired
        label={t("dialog.company")}
        placeholder={t("dialog.companyPlaceholder")}
        items={companies.map((company) => ({ id: company.id, label: company.alias }))}
        value={orgId}
        onChange={(next) => {
          setOrgId(next);
          setProjectId("");
        }}
        isDisabled={pending || companies.length < 2}
      />
      <SearchSelect
        label={t("dialog.project")}
        items={[
          { id: WHOLE_COMPANY_KEY, label: t("dialog.wholeCompany") },
          ...companyProjects.map((project) => ({ id: project.id, label: project.alias })),
        ]}
        value={projectId || WHOLE_COMPANY_KEY}
        onChange={(next) => setProjectId(next === WHOLE_COMPANY_KEY ? "" : next)}
        isDisabled={pending || !orgId}
        description={t("dialog.projectHint", { scope: projectId ? "project" : "organization" })}
      />
    </>
  );

  const identityFields = (
    <>
      <TextField
        fullWidth
        isRequired
        value={name}
        onChange={setName}
        maxLength={256}
        isDisabled={pending}
        isInvalid={name.length > 0 && !nameValid}
      >
        <Label>{t("dialog.name")}</Label>
        <Input placeholder={t("dialog.namePlaceholder")} />
        <FieldError>{t("dialog.nameRequired")}</FieldError>
      </TextField>
      <TextField fullWidth value={description} onChange={setDescription} maxLength={512} isDisabled={pending}>
        <Label>{t("dialog.description")}</Label>
        <Input />
        <Description>{t("dialog.descriptionHint")}</Description>
      </TextField>
    </>
  );

  const embeddingFields = (
    <>
      <div className="space-y-2">
        <SearchSelect
          isRequired={!defaults.embedding_model}
          label={t("dialog.embeddingModel")}
          placeholder={t("dialog.embeddingPlaceholder")}
          items={
            defaults.embedding_model
              ? modelItems("embedding", embeddingModel, defaults.embedding_model)
              : embeddingChoices.map((model) => modelPickerItem(model, internal))
          }
          value={embeddingModel || (defaults.embedding_model ? DEFAULT_KEY : "")}
          onChange={(key) => setEmbeddingModel(pickModel(key))}
          isDisabled={pending}
          description={t("dialog.embeddingHint", {
            hasDefault: defaults.embedding_model ? "true" : "false",
          })}
        />
        {testButton("embedding", embeddingModel, defaults.embedding_model)}
        {noEmbedding ? (
          <Alert status="warning">
            <Alert.Indicator />
            <Alert.Content className="min-w-0 gap-3">
              <div>
                <Alert.Title>{t("dialog.noEmbeddingTitle")}</Alert.Title>
                <Alert.Description>{t("dialog.noEmbedding", { canOpen: canOpenCatalog ? "true" : "false" })}</Alert.Description>
              </div>
              <div className="flex flex-wrap gap-2">
                {canOpenCatalog ? (
                  <Link
                    href="/models?role=embedding"
                    target="_blank"
                    rel="noopener"
                    className={buttonVariants({ size: "sm", variant: "secondary" })}
                  >
                    {t("dialog.openCatalog")}
                    <ArrowUpRight size={14} aria-hidden />
                  </Link>
                ) : null}
                <Button size="sm" variant="secondary" onPress={recheckModels} isPending={rechecking}>
                  <RefreshCw size={14} aria-hidden />
                  {t("dialog.recheckModels")}
                </Button>
              </div>
            </Alert.Content>
          </Alert>
        ) : null}
      </div>
      <NumberField
        fullWidth
        value={dimensions}
        onChange={setDimensions}
        minValue={0}
        maxValue={MAX_DIMENSIONS}
        formatOptions={formats.number.integer}
        isDisabled={pending}
      >
        <Label>{t("dialog.dimensions")}</Label>
        <NumberField.Group>
          <NumberField.DecrementButton />
          <NumberField.Input />
          <NumberField.IncrementButton />
        </NumberField.Group>
        <Description>{t("dialog.dimensionsHint")}</Description>
      </NumberField>
    </>
  );

  const helperModels = (
    <>
      <div className="space-y-2">
        <SearchSelect
          label={t("dialog.rerankModel")}
          items={modelItems("rerank", rerankModel, defaults.rerank_model)}
          value={rerankModel || DEFAULT_KEY}
          onChange={(key) => setRerankModel(pickModel(key))}
          isDisabled={pending}
          description={t("dialog.rerankHint")}
        />
        {testButton("rerank", rerankModel, defaults.rerank_model)}
      </div>
      <div className="space-y-2">
        <SearchSelect
          label={t("dialog.ocrModel")}
          items={modelItems("ocr", ocrModel, defaults.ocr_model)}
          value={ocrModel || DEFAULT_KEY}
          onChange={(key) => setOcrModel(pickModel(key))}
          isDisabled={pending}
          description={t("dialog.ocrHint")}
        />
        {testButton("ocr", ocrModel, defaults.ocr_model)}
      </div>
    </>
  );

  const chunkFields = (
    <div className="grid gap-4 sm:grid-cols-2">
      <NumberField
        fullWidth
        isRequired
        value={chunk}
        onChange={setChunk}
        minValue={MIN_CHUNK_TOKENS}
        maxValue={MAX_CHUNK_TOKENS}
        step={50}
        formatOptions={formats.number.integer}
        isDisabled={pending}
        isInvalid={!chunkValid}
      >
        <Label>{t("dialog.chunkSize")}</Label>
        <NumberField.Group>
          <NumberField.DecrementButton />
          <NumberField.Input />
          <NumberField.IncrementButton />
        </NumberField.Group>
        {chunkValid ? (
          <Description>{t("dialog.chunkSizeHint")}</Description>
        ) : (
          <FieldError>{t("dialog.chunkSizeHint")}</FieldError>
        )}
      </NumberField>
      <NumberField
        fullWidth
        isRequired
        value={overlap}
        onChange={setOverlap}
        minValue={0}
        maxValue={maxOverlap}
        step={50}
        formatOptions={formats.number.integer}
        isDisabled={pending}
        isInvalid={!overlapValid}
      >
        <Label>{t("dialog.chunkOverlap")}</Label>
        <NumberField.Group>
          <NumberField.DecrementButton />
          <NumberField.Input />
          <NumberField.IncrementButton />
        </NumberField.Group>
        {overlapValid ? (
          <Description>{t("dialog.chunkOverlapHint", { max: maxOverlap })}</Description>
        ) : (
          <FieldError>{t("dialog.chunkOverlapInvalid", { max: maxOverlap })}</FieldError>
        )}
      </NumberField>
    </div>
  );

  const expiryField = (
    <NumberField
      fullWidth
      value={expiry}
      onChange={setExpiry}
      minValue={1}
      maxValue={MAX_EXPIRY_DAYS}
      formatOptions={formats.number.integer}
      isDisabled={pending}
    >
      <Label>{t("dialog.expiry")}</Label>
      <NumberField.Group>
        <NumberField.DecrementButton />
        <NumberField.Input />
        <NumberField.IncrementButton />
      </NumberField.Group>
      <Description>
        {expiresOn
          ? t("dialog.expiresOn", { date: format.dateTime(expiresOn, "long") })
          : t("dialog.expiryHint")}
      </Description>
    </NumberField>
  );

  const storageField = (
    <NumberField
      fullWidth
      value={storageLimit}
      onChange={setStorageLimit}
      minValue={1}
      maxValue={MAX_STORAGE_LIMIT_MB}
      formatOptions={formats.number.integer}
      isDisabled={pending}
    >
      <Label>{t("dialog.storageLimit")}</Label>
      <NumberField.Group>
        <NumberField.DecrementButton />
        <NumberField.Input />
        <NumberField.IncrementButton />
      </NumberField.Group>
      <Description>
        {t("dialog.storageLimitHint", {
          hasDefault: defaultStoreLimitMb ? "true" : "false",
          limit: defaultStoreLimitMb ?? 0,
        })}
      </Description>
    </NumberField>
  );

  if (editing) {
    return (
      <FormDialog
        state={state}
        size="lg"
        icon={Library}
        title={t("dialog.title", { mode })}
        description={t("dialog.editHint")}
        submitLabel={t("dialog.submit", { mode })}
        pending={pending}
        isSubmitDisabled={!valid}
        onSubmit={save}
      >
        {identityFields}
        <Separator />
        {helperModels}
        {expiryField}
        {storageField}
        <p className="text-xs text-muted">
          {t("dialog.fixed", {
            model: editing.embeddingModel,
            dimensions: editing.embeddingDimensions,
            chunk: editing.chunkMaxTokens,
            overlap: editing.chunkOverlapTokens,
          })}
        </p>
      </FormDialog>
    );
  }

  return (
    <StepDialog
      state={state}
      size="lg"
      icon={Library}
      title={t("dialog.title", { mode })}
      description={t("dialog.createHint")}
      submitLabel={t("dialog.submit", { mode })}
      pending={pending}
      isSubmitDisabled={!valid}
      onSubmit={save}
      steps={[
        {
          id: "owner",
          title: t("dialog.step", { step: "owner" }),
          description: t("dialog.stepHint", { step: "owner" }),
          isValid: Boolean(orgId) && nameValid,
          content: (
            <>
              {ownerFields}
              {identityFields}
            </>
          ),
        },
        {
          id: "models",
          title: t("dialog.step", { step: "models" }),
          description: t("dialog.stepHint", { step: "models" }),
          optional: Boolean(defaults.embedding_model),
          isValid: embeddingValid,
          content: (
            <>
              {embeddingFields}
              {helperModels}
            </>
          ),
        },
        {
          id: "indexing",
          title: t("dialog.step", { step: "indexing" }),
          description: t("dialog.stepHint", { step: "indexing" }),
          optional: true,
          isValid: chunkValid && overlapValid,
          content: (
            <>
              {chunkFields}
              {expiryField}
              {storageField}
            </>
          ),
        },
      ]}
    />
  );
}
