"use client";

import { useEffect, useState, useTransition } from "react";
import {
  Alert,
  Button,
  Card,
  Chip,
  Description,
  Label,
  Modal,
  NumberField,
  Separator,
  Spinner,
  Switch,
  toast,
  type useOverlayState,
} from "@heroui/react";
import { ChevronLeft, Pencil, ShieldCheck } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import ChoiceCards from "@/components/console/choice-cards";
import IconTile from "@/components/console/icon-tile";
import MultiPicker from "@/components/console/multi-picker";
import { SectionLoading } from "@/components/console/page-status";
import { useErrorToast } from "@/components/console/use-error-toast";
import { formats } from "@/i18n/formats";
import { isActionFail } from "@/lib/http/action-result";
import { formatBytes } from "@/lib/utils/bytes";
import { MAX_STORAGE_LIMIT_MB } from "@/schemas/rag";
import type { KnowledgeAccessMode, KnowledgeAccessView, KnowledgePolicyView, KnowledgeSettings } from "@/types/knowledge";
import { loadKnowledgeAccessAction, updateKnowledgePolicyAction, updateKnowledgeSettingsAction } from "../_action";
import StorageMeter from "./storage-meter";

const MB = 1024 * 1024;

function limitValue(value: number | null): number {
  return value ?? Number.NaN;
}

function limitOf(value: number): number | null {
  return Number.isFinite(value) && value > 0 ? value : null;
}

function LimitField({
  label,
  hint,
  value,
  onChange,
  isDisabled,
}: {
  label: string;
  hint: string;
  value: number;
  onChange: (value: number) => void;
  isDisabled: boolean;
}) {
  return (
    <NumberField
      fullWidth
      value={value}
      onChange={onChange}
      minValue={1}
      maxValue={MAX_STORAGE_LIMIT_MB}
      formatOptions={formats.number.integer}
      isDisabled={isDisabled}
    >
      <Label>{label}</Label>
      <NumberField.Group>
        <NumberField.DecrementButton />
        <NumberField.Input />
        <NumberField.IncrementButton />
      </NumberField.Group>
      <Description>{hint}</Description>
    </NumberField>
  );
}

function CompanyEditor({
  policy,
  view,
  onBack,
  onSaved,
}: {
  policy: KnowledgePolicyView;
  view: KnowledgeAccessView;
  onBack: () => void;
  onSaved: (policy: KnowledgePolicyView) => void;
}) {
  const t = useTranslations("Knowledge.access");
  const showError = useErrorToast();
  const [enabled, setEnabled] = useState(policy.enabled);
  const [storage, setStorage] = useState(limitValue(policy.storageLimitMb));
  const [perUser, setPerUser] = useState(limitValue(policy.userLimitMb));
  const [restrict, setRestrict] = useState(policy.restrictUsers);
  const [userIds, setUserIds] = useState(policy.userIds);
  const [pending, start] = useTransition();
  const users = view.users.filter((user) => user.orgId === policy.orgId);
  const fallback = view.settings.company_limit_mb;

  function save() {
    start(async () => {
      const result = await updateKnowledgePolicyAction({
        orgId: policy.orgId,
        enabled,
        storageLimitMb: limitOf(storage),
        userLimitMb: limitOf(perUser),
        restrictUsers: restrict,
        userIds: restrict ? userIds : [],
      });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onSaved(result.policy);
      toast(t("saved"), { variant: "success" });
    });
  }

  return (
    <div className="space-y-4">
      <Button size="sm" variant="ghost" onPress={onBack} isDisabled={pending}>
        <ChevronLeft size={14} aria-hidden />
        {t("back")}
      </Button>
      <div className="space-y-1">
        <p className="text-sm font-medium break-words text-foreground">{policy.orgName}</p>
        <StorageMeter
          label={t("companyUsage")}
          meter={{ usedBytes: policy.usedBytes, limitBytes: (limitOf(storage) ?? fallback ?? 0) * MB || null }}
        />
      </div>
      <Switch isSelected={enabled} onChange={setEnabled} isDisabled={pending}>
        <Switch.Content>
          <Switch.Control>
            <Switch.Thumb />
          </Switch.Control>
          <Label>{t("enabled")}</Label>
        </Switch.Content>
        <Description>{t("enabledHint", { mode: view.settings.access })}</Description>
      </Switch>
      {enabled ? (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            <LimitField
              label={t("companyLimit")}
              hint={t("companyLimitHint", { hasDefault: fallback ? "true" : "false", limit: fallback ?? 0 })}
              value={storage}
              onChange={setStorage}
              isDisabled={pending}
            />
            <LimitField
              label={t("userLimit")}
              hint={t("userLimitHint")}
              value={perUser}
              onChange={setPerUser}
              isDisabled={pending}
            />
          </div>
          <Alert status={restrict ? "accent" : "default"}>
            <Alert.Content className="space-y-3">
              <Switch isSelected={restrict} onChange={setRestrict} isDisabled={pending || users.length === 0}>
                <Switch.Content>
                  <Switch.Control>
                    <Switch.Thumb />
                  </Switch.Control>
                  <Label>{t("restrict")}</Label>
                </Switch.Content>
                <Description>{users.length ? t("restrictHint") : t("noUsers")}</Description>
              </Switch>
              {restrict ? (
                <MultiPicker
                  label={t("users")}
                  placeholder={t("usersPlaceholder")}
                  searchLabel={t("usersSearch")}
                  emptyLabel={t("usersEmpty")}
                  items={users.map((user) => ({ id: user.id, label: user.name }))}
                  selected={userIds}
                  onChange={setUserIds}
                  isDisabled={pending}
                />
              ) : null}
            </Alert.Content>
          </Alert>
        </>
      ) : null}
      <div className="flex justify-end">
        <Button onPress={save} isPending={pending} isDisabled={restrict && userIds.length === 0}>
          {({ isPending }) => (
            <>
              {isPending ? <Spinner color="current" size="sm" /> : null}
              {t("saveCompany")}
            </>
          )}
        </Button>
      </div>
    </div>
  );
}

function GlobalSettings({
  view,
  onSaved,
}: {
  view: KnowledgeAccessView;
  onSaved: (settings: KnowledgeSettings) => void;
}) {
  const t = useTranslations("Knowledge.access");
  const showError = useErrorToast();
  const [mode, setMode] = useState<KnowledgeAccessMode>(view.settings.access);
  const [total, setTotal] = useState(limitValue(view.settings.storage_limit_mb));
  const [company, setCompany] = useState(limitValue(view.settings.company_limit_mb));
  const [store, setStore] = useState(limitValue(view.settings.store_limit_mb));
  const [pending, start] = useTransition();

  function save() {
    start(async () => {
      const result = await updateKnowledgeSettingsAction({
        access: mode,
        storage_limit_mb: limitOf(total),
        company_limit_mb: limitOf(company),
        store_limit_mb: limitOf(store),
      });
      if (isActionFail(result)) {
        showError(result.error);
        return;
      }
      onSaved(result.settings);
      toast(t("saved"), { variant: "success" });
    });
  }

  return (
    <Card variant="secondary">
      <Card.Header>
        <Card.Title>{t("globalTitle")}</Card.Title>
        <Card.Description>{t("globalHint")}</Card.Description>
      </Card.Header>
      <Card.Content className="space-y-4">
        <StorageMeter label={t("totalUsage")} meter={view.usage.global} />
        <ChoiceCards
          label={t("mode")}
          value={mode}
          onChange={setMode}
          columns={2}
          isDisabled={pending}
          options={[
            { id: "all", label: t("modeLabel", { mode: "all" }), hint: t("modeHint", { mode: "all" }) },
            { id: "selected", label: t("modeLabel", { mode: "selected" }), hint: t("modeHint", { mode: "selected" }) },
          ]}
        />
        <div className="grid gap-4 sm:grid-cols-3">
          <LimitField label={t("totalLimit")} hint={t("limitEmpty")} value={total} onChange={setTotal} isDisabled={pending} />
          <LimitField
            label={t("defaultCompanyLimit")}
            hint={t("limitEmpty")}
            value={company}
            onChange={setCompany}
            isDisabled={pending}
          />
          <LimitField
            label={t("defaultStoreLimit")}
            hint={t("limitEmpty")}
            value={store}
            onChange={setStore}
            isDisabled={pending}
          />
        </div>
      </Card.Content>
      <Card.Footer className="justify-end">
        <Button onPress={save} isPending={pending}>
          {({ isPending }) => (
            <>
              {isPending ? <Spinner color="current" size="sm" /> : null}
              {t("saveGlobal")}
            </>
          )}
        </Button>
      </Card.Footer>
    </Card>
  );
}

export default function AccessDialog({
  state,
  onSettings,
}: {
  state: ReturnType<typeof useOverlayState>;
  onSettings: (settings: KnowledgeSettings) => void;
}) {
  const t = useTranslations("Knowledge.access");
  const tCommon = useTranslations("Common");
  const format = useFormatter();
  const [view, setView] = useState<KnowledgeAccessView | null>(null);
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    loadKnowledgeAccessAction().then((result) => {
      if (!active) return;
      if (isActionFail(result)) {
        setFailed(true);
        return;
      }
      setView(result);
    });
    return () => {
      active = false;
    };
  }, []);

  const policy = editing && view ? view.policies.find((row) => row.orgId === editing) : undefined;

  return (
    <Modal.Backdrop variant="blur" isOpen={state.isOpen} onOpenChange={state.setOpen}>
      <Modal.Container>
        <Modal.Dialog className="max-w-3xl">
          {({ close }) => (
            <>
              <Modal.Header className="flex-row items-start gap-3">
                <IconTile icon={ShieldCheck} />
                <div className="min-w-0 flex-1">
                  <Modal.Heading>{t("title")}</Modal.Heading>
                  <p className="text-sm text-muted">{t("subtitle")}</p>
                </div>
              </Modal.Header>
              <Modal.Body className="max-h-[70vh] space-y-4 overflow-y-auto">
                {failed ? (
                  <Alert status="danger">
                    <Alert.Content>
                      <Alert.Description>{t("loadFailed")}</Alert.Description>
                    </Alert.Content>
                  </Alert>
                ) : !view ? (
                  <SectionLoading rows={4} />
                ) : policy ? (
                  <CompanyEditor
                    key={policy.orgId}
                    policy={policy}
                    view={view}
                    onBack={() => setEditing(null)}
                    onSaved={(saved) => {
                      setView({ ...view, policies: view.policies.map((row) => (row.orgId === saved.orgId ? saved : row)) });
                      setEditing(null);
                    }}
                  />
                ) : (
                  <>
                    <GlobalSettings
                      view={view}
                      onSaved={(settings) => {
                        setView({
                          ...view,
                          settings,
                          policies: view.policies.map((row) =>
                            row.configured ? row : { ...row, enabled: settings.access === "all" },
                          ),
                        });
                        onSettings(settings);
                      }}
                    />
                    <Separator />
                    <section aria-label={t("companies")} className="space-y-2">
                      <p className="text-sm font-medium text-foreground">{t("companies")}</p>
                      {view.policies.length === 0 ? (
                        <p className="text-sm text-muted">{t("noCompanies")}</p>
                      ) : (
                        <ul className="divide-y divide-border">
                          {view.policies.map((row) => (
                            <li key={row.orgId} className="flex flex-wrap items-center justify-between gap-3 py-2">
                              <div className="min-w-0 flex-1 space-y-0.5">
                                <p className="text-sm break-words text-foreground">{row.orgName}</p>
                                <p className="text-xs text-muted tabular-nums">
                                  {t("companyLine", {
                                    used: formatBytes(format, row.usedBytes),
                                    hasLimit: row.storageLimitMb ? "true" : "false",
                                    limit: formatBytes(format, (row.storageLimitMb ?? 0) * MB),
                                    restricted: row.restrictUsers ? "true" : "false",
                                    users: row.userIds.length,
                                  })}
                                </p>
                              </div>
                              <Chip size="sm" variant="soft" color={row.enabled ? "success" : "default"}>
                                {t("state", { enabled: row.enabled ? "true" : "false" })}
                              </Chip>
                              <Button
                                isIconOnly
                                size="sm"
                                variant="ghost"
                                aria-label={t("editCompany", { name: row.orgName })}
                                onPress={() => setEditing(row.orgId)}
                              >
                                <Pencil size={14} aria-hidden />
                              </Button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </section>
                  </>
                )}
              </Modal.Body>
              <Modal.Footer>
                <Button variant="tertiary" onPress={close}>
                  {tCommon("close")}
                </Button>
              </Modal.Footer>
            </>
          )}
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
